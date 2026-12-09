// Read-only history tools over volta-api's recorded TeslaMate/Fleet Telemetry
// data. None of these reach Tesla or wake the car.
import { InvalidArguments } from './commands';

export type HistorySpec = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  route: string;
  query(args: Record<string, unknown>, timeZone: string): Record<string, string>;
  shape?(body: unknown): unknown;
};

const vehicleId = { vehicle_id: { type: 'integer', minimum: 1 } };
const schema = (properties: Record<string, unknown> = {}) => ({ type: 'object', properties: { ...vehicleId, ...properties }, additionalProperties: false });

function only(args: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(args)) if (key !== 'vehicle_id' && !allowed.includes(key)) throw new InvalidArguments(`Unexpected argument: ${key}`);
}
function choice(args: Record<string, unknown>, key: string, values: string[], fallback: string) {
  const v = args[key] ?? fallback;
  if (typeof v !== 'string' || !values.includes(v)) throw new InvalidArguments(`${key} must be one of ${values.join(', ')}`);
  return v;
}
function page(args: Record<string, unknown>) {
  only(args, ['limit', 'from', 'to']);
  const q: Record<string, string> = {};
  const limit = args.limit ?? 10;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25) throw new InvalidArguments('limit must be an integer from 1 to 25');
  q.limit = String(limit);
  for (const key of ['from', 'to']) {
    const v = args[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(v) || !Number.isFinite(Date.parse(v))) {
      throw new InvalidArguments(`${key} must be an ISO 8601 date or timestamp`);
    }
    // volta-api takes UTC timestamps only; a bare date means its UTC midnight.
    q[key] = new Date(v).toISOString();
  }
  if (q.from && q.to && q.from >= q.to) throw new InvalidArguments('from must be before to');
  return q;
}
const pageSchema = schema({
  limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
  from: { type: 'string', description: 'ISO 8601 start, e.g. 2026-12-01' },
  to: { type: 'string', description: 'ISO 8601 end' },
});

export const HISTORY: HistorySpec[] = [
  {
    name: 'get_activity_summary', title: 'Activity summary',
    description: 'Distance, drives, charges, energy used and added, efficiency and charging cost for today, the last 7 days or the last 30 days.',
    inputSchema: schema({ range: { type: 'string', enum: ['today', '7d', '30d'], default: '7d' } }),
    route: 'summary',
    query: (a, tz) => { only(a, ['range']); return { range: choice(a, 'range', ['today', '7d', '30d'], '7d'), tz }; },
  },
  {
    name: 'get_recent_drives', title: 'Recent drives',
    description: 'Finished drives, newest first: distance, duration, battery used, efficiency (Wh/km), speeds.',
    inputSchema: pageSchema, route: 'drives', query: page,
  },
  {
    name: 'get_recent_charges', title: 'Recent charging sessions',
    description: 'Charging sessions, newest first: energy added, battery levels, peak power, fast charger, cost.',
    inputSchema: pageSchema, route: 'charges', query: page,
  },
  {
    name: 'get_battery_health', title: 'Battery health',
    description: 'Estimated battery capacity and health percent, rated range at 100%, and average idle drain.',
    inputSchema: schema(), route: 'battery',
    query: a => { only(a, []); return {}; },
    // The full history can be long; the latest 24 points are enough to talk about a trend.
    shape: body => {
      const b = body as Record<string, unknown>;
      return Array.isArray(b.history) ? { ...b, history: b.history.slice(-24) } : b;
    },
  },
  {
    name: 'get_records', title: 'Personal records',
    description: 'Longest drive, most efficient drive, biggest day, longest streak, biggest and fastest charge.',
    inputSchema: schema(), route: 'records',
    query: (a, tz) => { only(a, []); return { tz }; },
  },
  {
    name: 'get_mileage', title: 'Mileage by period',
    description: 'Distance, drive count and energy used per day, week or month.',
    inputSchema: schema({ bucket: { type: 'string', enum: ['day', 'week', 'month'], default: 'month' } }),
    route: 'mileage',
    query: a => { only(a, ['bucket']); return { bucket: choice(a, 'bucket', ['day', 'week', 'month'], 'month') }; },
  },
];

// Keys that place the car somewhere. Removed from every history result unless
// location sharing is on; route paths are always removed.
const LOCATION_KEYS = new Set(['address', 'startAddress', 'endAddress', 'placeName', 'latitude', 'longitude', 'city', 'street', 'location']);
const ALWAYS_DROP = new Set(['path']);

export function redact(value: unknown, shareLocation: boolean): unknown {
  if (Array.isArray(value)) return value.map(v => redact(v, shareLocation));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (ALWAYS_DROP.has(k) || (!shareLocation && LOCATION_KEYS.has(k))) continue;
    out[k] = redact(v, shareLocation);
  }
  return out;
}
