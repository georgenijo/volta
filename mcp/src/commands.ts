// Which vehicle actions the MCP server offers, how each maps onto volta-api's
// command contract, and how confirmation works.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export type Tier = 'standard' | 'high';
export type ConfirmationMode = 'chat' | 'out_of_band';

type Schema = Record<string, unknown>;
export type CommandSpec = {
  tool: string;
  title: string;
  description: string;
  tier: Tier;
  // volta-api command name.
  upstream: string;
  // False while volta-api has no such command (`share_destination` and
  // `remote_start_drive`, stage 2 of docs/tesla-integration-feasibility.md).
  // Unready commands are never offered, even when commands are enabled.
  ready?: false;
  inputSchema: Schema;
  // Validates tool arguments and returns the volta-api body, or throws.
  params(args: Record<string, unknown>): Record<string, unknown>;
  // One line a person can check before approving.
  summary(params: Record<string, unknown>): string;
};

export class InvalidArguments extends Error {}

const vehicleId = { vehicle_id: { type: 'integer', minimum: 1, description: 'Volta vehicle id. Optional when one vehicle is configured.' } };
const objectSchema = (properties: Schema = {}, required: string[] = []) => ({ type: 'object', properties: { ...vehicleId, ...properties }, required, additionalProperties: false });

function only(args: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(args)) if (key !== 'vehicle_id' && !allowed.includes(key)) throw new InvalidArguments(`Unexpected argument: ${key}`);
}
const none = (args: Record<string, unknown>) => { only(args, []); return {}; };
function integer(args: Record<string, unknown>, key: string, min: number, max: number) {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new InvalidArguments(`${key} must be an integer from ${min} to ${max}`);
  return v;
}
function celsius(args: Record<string, unknown>, key: string) {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 15 || v > 28) throw new InvalidArguments(`${key} must be a number from 15 to 28`);
  return Math.round(v * 2) / 2;
}

// A destination is free text the car's navigation resolves. This server never
// geocodes it. Control characters and oversized input are refused.
export function destination(args: Record<string, unknown>) {
  only(args, ['destination']);
  const v = args.destination;
  if (typeof v !== 'string') throw new InvalidArguments('destination must be a string');
  const trimmed = v.trim().replace(/\s+/g, ' ');
  if (trimmed.length < 3 || trimmed.length > 300) throw new InvalidArguments('destination must be 3 to 300 characters');
  if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) throw new InvalidArguments('destination contains control characters');
  return { destination: trimmed };
}

export const COMMANDS: CommandSpec[] = [
  { tool: 'lock_vehicle', title: 'Lock the car', description: 'Lock all doors.', tier: 'standard', upstream: 'lock', inputSchema: objectSchema(), params: none, summary: () => 'Lock the car' },
  { tool: 'start_climate', title: 'Start climate', description: 'Turn on cabin climate (HVAC) at the current set temperature.', tier: 'standard', upstream: 'climate_on', inputSchema: objectSchema(), params: none, summary: () => 'Turn climate on' },
  { tool: 'stop_climate', title: 'Stop climate', description: 'Turn off cabin climate.', tier: 'standard', upstream: 'climate_off', inputSchema: objectSchema(), params: none, summary: () => 'Turn climate off' },
  {
    tool: 'set_cabin_temperature', title: 'Set cabin temperature', description: 'Set driver and passenger temperature in °C (15–28).', tier: 'standard', upstream: 'set_temps',
    inputSchema: objectSchema({ celsius: { type: 'number', minimum: 15, maximum: 28 } }, ['celsius']),
    params: a => { only(a, ['celsius']); const c = celsius(a, 'celsius'); return { driverTempC: c, passengerTempC: c }; },
    summary: p => `Set cabin temperature to ${p.driverTempC} °C`,
  },
  { tool: 'start_charging', title: 'Start charging', description: 'Start charging if plugged in.', tier: 'standard', upstream: 'charge_start', inputSchema: objectSchema(), params: none, summary: () => 'Start charging' },
  { tool: 'stop_charging', title: 'Stop charging', description: 'Stop charging.', tier: 'standard', upstream: 'charge_stop', inputSchema: objectSchema(), params: none, summary: () => 'Stop charging' },
  {
    tool: 'set_charge_limit', title: 'Set charge limit', description: 'Set the charge limit percent (50–100).', tier: 'standard', upstream: 'set_charge_limit',
    inputSchema: objectSchema({ percent: { type: 'integer', minimum: 50, maximum: 100 } }, ['percent']),
    params: a => { only(a, ['percent']); return { percent: integer(a, 'percent', 50, 100) }; },
    summary: p => `Set charge limit to ${p.percent}%`,
  },
  {
    tool: 'send_destination', title: 'Send destination', description: "Send an address or place name to the car's navigation. The car resolves it; nothing is geocoded here.", tier: 'standard', upstream: 'share_destination', ready: false,
    inputSchema: objectSchema({ destination: { type: 'string', minLength: 3, maxLength: 300 } }, ['destination']),
    params: destination,
    summary: p => `Send destination to the car: "${p.destination}"`,
  },
  // High tier: off unless named in VOLTA_ENABLE_HIGH_RISK, and always
  // confirmed out of band even when standard commands use chat confirmation.
  { tool: 'unlock_vehicle', title: 'Unlock the car', description: 'Unlock all doors.', tier: 'high', upstream: 'unlock', inputSchema: objectSchema(), params: none, summary: () => 'UNLOCK the car' },
  { tool: 'open_trunk', title: 'Open rear trunk', description: 'Open the rear trunk.', tier: 'high', upstream: 'actuate_trunk', inputSchema: objectSchema(), params: a => { none(a); return { whichTrunk: 'rear' }; }, summary: () => 'OPEN the rear trunk' },
  { tool: 'open_frunk', title: 'Open front trunk', description: 'Open the front trunk.', tier: 'high', upstream: 'actuate_trunk', inputSchema: objectSchema(), params: a => { none(a); return { whichTrunk: 'front' }; }, summary: () => 'OPEN the front trunk' },
  { tool: 'remote_start', title: 'Remote start', description: 'Allow keyless driving for two minutes.', tier: 'high', upstream: 'remote_start_drive', ready: false, inputSchema: objectSchema(), params: none, summary: () => 'ENABLE KEYLESS DRIVING (remote start)' },
];

// Only ready commands can be named in VOLTA_ENABLE_HIGH_RISK, so naming an
// unready one is a config error instead of a silent no-op.
export const HIGH_RISK_TOOLS = COMMANDS.filter(c => c.tier === 'high' && c.ready !== false).map(c => c.tool);

export function enabledCommands(highRisk: Set<string>) {
  return COMMANDS.filter(c => c.ready !== false && (c.tier === 'standard' || highRisk.has(c.tool)));
}

// Delivers a one-time approval code to the owner through a channel the model
// cannot read (push notification, the Volta app, a pager). The prototype ships
// only an in-memory and a local-file notifier.
export interface Notifier {
  send(message: { ref: string; summary: string; code: string; expiresAt: Date }): Promise<void>;
}

type Pending = {
  id: string;
  vehicleId: number;
  spec: CommandSpec;
  params: Record<string, unknown>;
  summary: string;
  mode: ConfirmationMode;
  codeSha256: Buffer | null;
  expiresAt: number;
  attempts: number;
  state: 'pending' | 'executing' | 'done';
  result?: unknown;
};

export type ConfirmationOptions = {
  ttlMs: number; maxPending: number; maxAttempts: number; now: () => number;
  // Wrong codes across all confirmations: reaching the limit within the
  // window locks out every out-of-band request and confirm for that window,
  // so cycling request → guess → discard cannot brute-force a code.
  lockoutWrongCodes?: number; lockoutMs?: number;
};

export class Confirmations {
  private readonly items = new Map<string, Pending>();
  private wrong: number[] = [];
  constructor(private readonly options: ConfirmationOptions) {}

  lockedOut() {
    const window = this.options.lockoutMs ?? 15 * 60_000;
    this.wrong = this.wrong.filter(t => t > this.options.now() - window);
    return this.wrong.length >= (this.options.lockoutWrongCodes ?? 5);
  }

  full() {
    this.sweep();
    return [...this.items.values()].filter(p => p.state === 'pending').length >= this.options.maxPending;
  }

  private sweep() {
    const now = this.options.now();
    for (const [id, p] of this.items) {
      // Pending requests expire with their TTL; finished ones are kept ten
      // minutes so a repeated confirm replays instead of resending.
      const keep = p.state === 'pending' ? p.expiresAt : p.expiresAt + 10 * 60_000;
      if (keep <= now && p.state !== 'executing') this.items.delete(id);
    }
  }

  create(vehicleId: number, spec: CommandSpec, params: Record<string, unknown>, mode: ConfirmationMode) {
    if (this.full()) throw new InvalidArguments('Too many unconfirmed commands; confirm or cancel one first');
    if (mode === 'out_of_band' && this.lockedOut()) throw new InvalidArguments('Too many wrong approval codes recently; try again in 15 minutes');
    // 128 random bits, URL-safe: also used as volta-api's Idempotency-Key.
    const id = randomBytes(16).toString('base64url');
    const code = mode === 'out_of_band' ? String(randomInt(0, 1_000_000)).padStart(6, '0') : null;
    const item: Pending = {
      id, vehicleId, spec, params, summary: spec.summary(params), mode,
      codeSha256: code ? createHash('sha256').update(code).digest() : null,
      expiresAt: this.options.now() + this.options.ttlMs, attempts: 0, state: 'pending',
    };
    this.items.set(id, item);
    return { item, code };
  }

  get(id: string) { this.sweep(); return this.items.get(id); }

  // Returns the item ready to execute (marked executing), or a refusal.
  claim(id: string, code: unknown): { ok: true; item: Pending } | { ok: false; reason: string; replay?: unknown } {
    const item = this.get(id);
    if (!item) return { ok: false, reason: 'unknown_or_expired' };
    if (item.state === 'done') return { ok: false, reason: 'already_confirmed', replay: item.result };
    if (item.state === 'executing') return { ok: false, reason: 'in_progress' };
    if (item.mode === 'out_of_band') {
      if (this.lockedOut()) return { ok: false, reason: 'locked_out' };
      const presented = typeof code === 'string' && /^\d{6}$/.test(code) ? createHash('sha256').update(code).digest() : null;
      if (!presented || !timingSafeEqual(presented, item.codeSha256!)) {
        item.attempts++;
        // Only real guesses count toward the global lockout: a missing or
        // malformed code can't hit, so it shouldn't lock the owner out.
        if (presented) this.wrong.push(this.options.now());
        if (item.attempts >= this.options.maxAttempts) { this.items.delete(id); return { ok: false, reason: 'too_many_attempts' }; }
        return { ok: false, reason: 'wrong_code' };
      }
    }
    item.state = 'executing';
    return { ok: true, item };
  }

  finish(item: Pending, result: unknown) { item.state = 'done'; item.result = result; }

  cancel(id: string) {
    const item = this.get(id);
    if (!item || item.state !== 'pending') return false;
    this.items.delete(id);
    return true;
  }
}

// Rolling-window limit (default one minute).
export class RateLimit {
  private readonly sent: number[] = [];
  constructor(private readonly perMinute: number, private readonly now: () => number, private readonly windowMs = 60_000) {}
  take() {
    const cutoff = this.now() - this.windowMs;
    while (this.sent.length && this.sent[0]! <= cutoff) this.sent.shift();
    if (this.sent.length >= this.perMinute) return false;
    this.sent.push(this.now());
    return true;
  }
}
