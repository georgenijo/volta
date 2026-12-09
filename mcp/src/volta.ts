// The only upstream this server talks to is volta-api. It never calls Tesla:
// reads come from recorded TeslaMate/Fleet Telemetry data (no wake, no Fleet
// API spend) and commands go through volta-api → commander → tesla-http-proxy.

export type Vehicle = { id: number; name: string | null; model: string | null; hasData: boolean };

export type Location = { latitude: number; longitude: number; heading: number | null; address: string | null; placeName: string | null };

// The subset of volta-api's VehicleStatus (docs/API.md) this server uses.
export type VehicleStatus = {
  vehicleId: number;
  state: string;
  updatedAt: string | null;
  batteryLevel: number | null;
  usableBatteryLevel: number | null;
  ratedRangeKm: number | null;
  estRangeKm: number | null;
  chargeLimit: number | null;
  chargingState: string | null;
  chargerPowerKw: number | null;
  minutesToFull: number | null;
  insideTempC: number | null;
  outsideTempC: number | null;
  climateOn: boolean | null;
  driverTempSettingC: number | null;
  locked: boolean | null;
  sentryMode: boolean | null;
  chargePortDoorOpen?: boolean | null;
  location: Location | null;
  locationUpdatedAt: string | null;
};

export type CommandResult =
  | { ok: true; requestId: string | null; replayed: boolean }
  | { ok: false; status: number; code: string; message: string; retryAfter: number | null };

export interface VoltaApi {
  vehicles(): Promise<Vehicle[]>;
  status(vehicleId: number): Promise<VehicleStatus>;
  command(vehicleId: number, name: string, params: Record<string, unknown>, idempotencyKey: string): Promise<CommandResult>;
  // GET of a read-only volta-api history route, e.g. /v1/vehicles/1/summary.
  read(path: string, query?: Record<string, string>): Promise<unknown>;
}

export class UpstreamError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

// Only loopback HTTP or HTTPS is allowed, so the device token never crosses a
// network in clear text.
export function checkApiUrl(raw: string) {
  const url = new URL(raw);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('VOLTA_API_URL must be https:// or loopback http://');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('VOLTA_API_URL must not carry credentials, query or fragment');
  return url.toString().replace(/\/$/, '');
}

export class HttpVoltaApi implements VoltaApi {
  constructor(private readonly base: string, private readonly deviceToken: () => string, private readonly fetcher: typeof fetch = fetch) {}

  private async call(path: string, init: RequestInit & { timeoutMs: number }) {
    const response = await this.fetcher(`${this.base}${path}`, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(init.timeoutMs),
      headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${this.deviceToken()}`, Accept: 'application/json' },
    });
    const text = await response.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    return { response, body };
  }

  private static error(status: number, body: unknown) {
    const e = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    return {
      code: typeof e?.code === 'string' ? e.code : 'upstream_error',
      message: typeof e?.message === 'string' ? e.message.slice(0, 300) : `volta-api returned HTTP ${status}`,
    };
  }

  async vehicles() {
    const { response, body } = await this.call('/v1/vehicles', { method: 'GET', timeoutMs: 10_000 });
    if (!response.ok || !Array.isArray(body)) { const e = HttpVoltaApi.error(response.status, body); throw new UpstreamError(response.status, e.code, e.message); }
    return body as Vehicle[];
  }

  async status(vehicleId: number) {
    const { response, body } = await this.call(`/v1/vehicles/${vehicleId}/status`, { method: 'GET', timeoutMs: 10_000 });
    if (!response.ok || body === null || typeof body !== 'object') { const e = HttpVoltaApi.error(response.status, body); throw new UpstreamError(response.status, e.code, e.message); }
    return body as VehicleStatus;
  }

  async read(path: string, query: Record<string, string> = {}) {
    if (!/^\/v1\/vehicles\/\d+\/[a-z-]+$/.test(path)) throw new UpstreamError(400, 'invalid_path', 'Not a vehicle read route');
    const qs = new URLSearchParams(query).toString();
    const { response, body } = await this.call(qs ? `${path}?${qs}` : path, { method: 'GET', timeoutMs: 15_000 });
    if (!response.ok || body === null || typeof body !== 'object') { const e = HttpVoltaApi.error(response.status, body); throw new UpstreamError(response.status, e.code, e.message); }
    return body;
  }

  async command(vehicleId: number, name: string, params: Record<string, unknown>, idempotencyKey: string): Promise<CommandResult> {
    // volta-api allows 70 seconds: commander may wake the car once and retry.
    const { response, body } = await this.call(`/v1/vehicles/${vehicleId}/commands/${encodeURIComponent(name)}`, {
      method: 'POST', timeoutMs: 75_000, body: JSON.stringify(params),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    });
    if (response.ok && (body as { ok?: unknown } | null)?.ok === true) {
      const id = (body as { requestId?: unknown }).requestId;
      return { ok: true, requestId: typeof id === 'string' ? id : null, replayed: response.headers.get('Idempotency-Replayed') === 'true' };
    }
    const e = HttpVoltaApi.error(response.status, body);
    const retry = Number(response.headers.get('Retry-After'));
    return { ok: false, status: response.status, code: e.code, message: e.message, retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null };
  }
}

// Exchanges a one-time pairing code (made on the server with `bun run cli pair`)
// for this machine's own device token. The token is returned to the caller for
// encrypted storage and never printed.
export async function pairDevice(base: string, code: string, deviceName: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(`${base}/v1/auth/pair`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ code, deviceName }),
  });
  let body: unknown = null;
  try { body = await response.json(); } catch { /* non-JSON */ }
  const token = (body as { token?: unknown } | null)?.token;
  if (!response.ok || typeof token !== 'string' || token.length < 16) {
    const e = (body as { error?: { code?: unknown } } | null)?.error;
    throw new UpstreamError(response.status, typeof e?.code === 'string' ? e.code : 'pairing_failed', `Pairing failed (HTTP ${response.status}${typeof e?.code === 'string' ? `, ${e.code}` : ''})`);
  }
  const device = (body as { device?: { id?: unknown } }).device;
  return { token, deviceId: typeof device?.id === 'number' ? device.id : null };
}
