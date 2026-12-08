import { HIGH_RISK_TOOLS, type ConfirmationMode } from './commands';
import { checkApiUrl } from './volta';

export type Config = {
  hostname: string;
  port: number;
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
  apiUrl: string;
  dataDir: string;
  commandsEnabled: boolean;
  confirmation: ConfirmationMode;
  highRisk: Set<string>;
  shareLocation: boolean;
  defaultVehicleId: number | null;
  notifyFile: string | null;
};

const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const flag = (v: string | undefined, name: string) => {
  if (v === undefined || v === '' || v === 'false') return false;
  if (v === 'true') return true;
  throw new Error(`${name} must be true or false`);
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const [hostname = '', portText = ''] = (env.VOLTA_MCP_LISTEN ?? '127.0.0.1:8860').split(/:(?=\d+$)/);
  // Loopback only. `tailscale serve` (tailnet-only HTTPS) proxies to it; this
  // process never listens on a routable address.
  if (!['127.0.0.1', '::1', 'localhost'].includes(hostname)) throw new Error('VOLTA_MCP_LISTEN must be a loopback address');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('VOLTA_MCP_LISTEN needs a port');
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...list(env.VOLTA_MCP_ALLOWED_HOSTS).map(h => h.toLowerCase())]);

  const confirmation = (env.VOLTA_MCP_CONFIRMATION ?? 'out_of_band') as ConfirmationMode;
  if (confirmation !== 'chat' && confirmation !== 'out_of_band') throw new Error('VOLTA_MCP_CONFIRMATION must be chat or out_of_band');
  const highRisk = new Set(list(env.VOLTA_MCP_ENABLE_HIGH_RISK));
  for (const name of highRisk) if (!HIGH_RISK_TOOLS.includes(name)) throw new Error(`VOLTA_MCP_ENABLE_HIGH_RISK: unknown command ${name}`);
  if (highRisk.size && env.VOLTA_MCP_COMMANDS_ENABLED !== 'true') throw new Error('VOLTA_MCP_ENABLE_HIGH_RISK needs VOLTA_MCP_COMMANDS_ENABLED=true');

  const vehicle = env.VOLTA_MCP_VEHICLE_ID;
  const defaultVehicleId = vehicle ? Number(vehicle) : null;
  if (defaultVehicleId !== null && (!Number.isInteger(defaultVehicleId) || defaultVehicleId < 1)) throw new Error('VOLTA_MCP_VEHICLE_ID must be a positive integer');
  if (!env.VOLTA_MCP_DATA_DIR) throw new Error('VOLTA_MCP_DATA_DIR is required');

  return {
    hostname, port, allowedHosts,
    allowedOrigins: new Set(list(env.VOLTA_MCP_ALLOWED_ORIGINS)),
    apiUrl: checkApiUrl(env.VOLTA_API_URL ?? 'http://127.0.0.1:8081'),
    dataDir: env.VOLTA_MCP_DATA_DIR,
    commandsEnabled: flag(env.VOLTA_MCP_COMMANDS_ENABLED, 'VOLTA_MCP_COMMANDS_ENABLED'),
    confirmation, highRisk,
    shareLocation: flag(env.VOLTA_MCP_SHARE_LOCATION, 'VOLTA_MCP_SHARE_LOCATION'),
    defaultVehicleId,
    notifyFile: env.VOLTA_MCP_NOTIFY_FILE || null,
  };
}
