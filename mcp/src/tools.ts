import { COMMANDS, Confirmations, InvalidArguments, RateLimit, enabledCommands, type CommandSpec, type ConfirmationMode, type Notifier } from './commands';
import { HISTORY, allowedFields, pick } from './history';
import { UpstreamError, type VoltaApi, type VehicleStatus } from './volta';

export type ToolResult = { content: { type: 'text'; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
export type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
};

export type AuditEvent = { tool: string; command?: string; ref?: string; outcome: string };

export type ToolsOptions = {
  api: VoltaApi;
  notifier: Notifier | null;
  // Off: only read tools are offered (stage 1). On: command tools plus
  // confirm_command/cancel_command.
  commandsEnabled: boolean;
  confirmation: ConfirmationMode;
  highRisk: Set<string>;
  shareLocation: boolean;
  defaultVehicleId: number | null;
  // IANA zone for day boundaries in summaries and records.
  timeZone?: string;
  now: () => number;
  audit: (event: AuditEvent) => void;
  commandsPerMinute?: number;
};

const KM_PER_MI = 1.609344;
const mi = (km: number | null) => km == null ? null : Math.round(km / KM_PER_MI);

function result(data: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, ...(isError ? { isError: true } : {}) };
}
const failure = (code: string, message: string, extra: Record<string, unknown> = {}) => result({ error: code, message, ...extra }, true);

function ageSeconds(at: string | null, now: number) {
  if (!at) return null;
  const t = Date.parse(at);
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null;
}

export class Tools {
  private readonly confirmations: Confirmations;
  private readonly limit: RateLimit;
  private readonly requests: RateLimit;
  private readonly commands: Map<string, CommandSpec>;

  constructor(private readonly o: ToolsOptions) {
    if (o.commandsEnabled && o.confirmation === 'out_of_band' && !o.notifier) throw new Error('out_of_band confirmation needs a notifier');
    if (o.highRisk.size && !o.commandsEnabled) throw new Error('high-risk commands need commands enabled');
    if (o.highRisk.size && !o.notifier) throw new Error('high-risk commands need a notifier for out-of-band confirmation');
    for (const name of o.highRisk) if (!COMMANDS.some(c => c.tool === name && c.tier === 'high')) throw new Error(`Unknown high-risk command: ${name}`);
    this.confirmations = new Confirmations({ ttlMs: 120_000, maxPending: 5, maxAttempts: 3, now: o.now });
    this.limit = new RateLimit(o.commandsPerMinute ?? 6, o.now);
    // Command requests (each may send the owner a code): 10 per 10 minutes.
    this.requests = new RateLimit(10, o.now, 10 * 60_000);
    this.commands = new Map(o.commandsEnabled ? enabledCommands(o.highRisk).map(c => [c.tool, c]) : []);
  }

  list(): ToolDefinition[] {
    const read = { readOnlyHint: true, openWorldHint: false };
    const vehicleOnly = { type: 'object', properties: { vehicle_id: { type: 'integer', minimum: 1 } }, additionalProperties: false };
    const tools: ToolDefinition[] = [
      { name: 'list_vehicles', title: 'List vehicles', description: 'List the vehicles Volta knows about.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: read },
      {
        name: 'get_vehicle_status', title: 'Vehicle status',
        description: 'Battery, range, charging, lock, sentry and climate state from recorded telemetry. Never wakes the car and costs nothing at Tesla. Check dataAgeSeconds: values can be stale while the car sleeps.',
        inputSchema: vehicleOnly, annotations: read,
      },
    ];
    for (const h of HISTORY) tools.push({ name: h.name, title: h.title, description: `${h.description} Recorded data; never wakes the car.`, inputSchema: h.inputSchema, annotations: read });
    if (this.o.shareLocation) tools.push({
      name: 'get_vehicle_location', title: 'Vehicle location', description: 'Last recorded position, with the place name if known. Never wakes the car.',
      inputSchema: vehicleOnly, annotations: read,
    });
    for (const spec of this.commands.values()) {
      const how = this.modeFor(spec) === 'out_of_band'
        ? 'A 6-digit code is sent to the owner\'s phone; ask the user for it, then call confirm_command.'
        : 'Show the summary to the user and call confirm_command only after they explicitly approve it.';
      tools.push({
        name: spec.tool, title: spec.title,
        description: `${spec.description} Does not act immediately: returns a confirmation_id. ${how}`,
        inputSchema: spec.inputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      });
    }
    if (this.commands.size) tools.push(
      {
        name: 'confirm_command', title: 'Confirm a vehicle command',
        description: 'Carry out a command the user approved. Pass the confirmation_id, and the 6-digit code when one was sent to the owner.',
        inputSchema: { type: 'object', properties: { confirmation_id: { type: 'string' }, code: { type: 'string', pattern: '^[0-9]{6}$' } }, required: ['confirmation_id'], additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      {
        name: 'cancel_command', title: 'Cancel a vehicle command', description: 'Discard a command that has not been confirmed.',
        inputSchema: { type: 'object', properties: { confirmation_id: { type: 'string' } }, required: ['confirmation_id'], additionalProperties: false },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    );
    return tools;
  }

  has(name: string) { return this.list().some(t => t.name === name); }

  private modeFor(spec: CommandSpec): ConfirmationMode {
    return spec.tier === 'high' ? 'out_of_band' : this.o.confirmation;
  }

  private async vehicle(args: Record<string, unknown>) {
    if (args.vehicle_id !== undefined) {
      const v = args.vehicle_id;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new InvalidArguments('vehicle_id must be a positive integer');
      return v;
    }
    if (this.o.defaultVehicleId) return this.o.defaultVehicleId;
    const vehicles = await this.o.api.vehicles();
    if (vehicles.length === 1) return vehicles[0]!.id;
    throw new InvalidArguments(vehicles.length ? 'Several vehicles: pass vehicle_id (see list_vehicles)' : 'No vehicles found');
  }

  async call(name: string, raw: unknown): Promise<ToolResult> {
    const args = (raw ?? {}) as Record<string, unknown>;
    if (typeof args !== 'object' || Array.isArray(args)) return failure('invalid_arguments', 'Arguments must be an object');
    try {
      switch (name) {
        case 'list_vehicles': return await this.listVehicles(args);
        case 'get_vehicle_status': return await this.status(args);
        case 'get_vehicle_location': if (this.o.shareLocation) return await this.location(args); break;
        case 'confirm_command': if (this.commands.size) return await this.confirm(args); break;
        case 'cancel_command': if (this.commands.size) return this.cancel(args); break;
      }
      const history = HISTORY.find(h => h.name === name);
      if (history) return await this.history(history, args);
      const spec = this.commands.get(name);
      if (spec) return await this.request(spec, args);
      return failure('unknown_tool', `Tool ${name} is not available`);
    } catch (error) {
      if (error instanceof InvalidArguments) return failure('invalid_arguments', error.message);
      if (error instanceof UpstreamError) return failure(error.code, error.message);
      this.o.audit({ tool: name, outcome: 'internal_error' });
      return failure('unavailable', 'Volta is unreachable right now');
    }
  }

  private async listVehicles(args: Record<string, unknown>) {
    if (Object.keys(args).length) throw new InvalidArguments('list_vehicles takes no arguments');
    const vehicles = await this.o.api.vehicles();
    return result({ vehicles: vehicles.map(v => ({ id: v.id, name: v.name, model: v.model, hasData: v.hasData })) });
  }

  private async status(args: Record<string, unknown>) {
    for (const key of Object.keys(args)) if (key !== 'vehicle_id') throw new InvalidArguments(`Unexpected argument: ${key}`);
    const s: VehicleStatus = await this.o.api.status(await this.vehicle(args));
    const now = this.o.now();
    return result({
      vehicleId: s.vehicleId, state: s.state, updatedAt: s.updatedAt, dataAgeSeconds: ageSeconds(s.updatedAt, now),
      battery: { percent: s.batteryLevel, usablePercent: s.usableBatteryLevel, chargeLimitPercent: s.chargeLimit },
      range: { ratedKm: s.ratedRangeKm, ratedMiles: mi(s.ratedRangeKm), estimatedKm: s.estRangeKm, estimatedMiles: mi(s.estRangeKm) },
      charging: { state: s.chargingState, powerKw: s.chargerPowerKw, minutesToFull: s.minutesToFull, portOpen: s.chargePortDoorOpen ?? null },
      security: { locked: s.locked, sentryMode: s.sentryMode },
      climate: { on: s.climateOn, insideC: s.insideTempC, outsideC: s.outsideTempC, setpointC: s.driverTempSettingC },
      note: 'null means not recorded. Recorded data, not a live poll; the car was not woken.',
    });
  }

  private async history(h: typeof HISTORY[number], args: Record<string, unknown>) {
    const query = h.query(args, this.o.timeZone ?? 'UTC');
    const id = await this.vehicle(args);
    const body = await this.o.api.read(`/v1/vehicles/${id}/${h.route}`, query);
    const shaped = pick(h.shape ? h.shape(body) : body, allowedFields(h, this.o.shareLocation));
    return result(Array.isArray(shaped) ? { vehicleId: id, items: shaped } : { vehicleId: id, ...shaped as Record<string, unknown> });
  }

  private async location(args: Record<string, unknown>) {
    for (const key of Object.keys(args)) if (key !== 'vehicle_id') throw new InvalidArguments(`Unexpected argument: ${key}`);
    const s = await this.o.api.status(await this.vehicle(args));
    this.o.audit({ tool: 'get_vehicle_location', outcome: s.location ? 'shared' : 'none' });
    if (!s.location) return result({ vehicleId: s.vehicleId, location: null });
    const { latitude, longitude, address, placeName } = s.location;
    return result({ vehicleId: s.vehicleId, location: { latitude, longitude, placeName, address }, updatedAt: s.locationUpdatedAt, dataAgeSeconds: ageSeconds(s.locationUpdatedAt, this.o.now()) });
  }

  private async request(spec: CommandSpec, args: Record<string, unknown>) {
    const params = spec.params(args);
    const vehicleId = await this.vehicle(args);
    const mode = this.modeFor(spec);
    // Refusals that create() would make are checked first, so they don't
    // spend the request budget.
    if (mode === 'out_of_band' && this.confirmations.lockedOut()) return failure('locked_out', 'Too many wrong approval codes recently; try again in 15 minutes.', { retryAfterSeconds: 900 });
    if (this.confirmations.full()) throw new InvalidArguments('Too many unconfirmed commands; confirm or cancel one first');
    if (!this.requests.take()) return failure('rate_limited', 'Too many command requests; try again in a few minutes.', { retryAfterSeconds: 600 });
    const { item, code } = this.confirmations.create(vehicleId, spec, params, mode);
    if (code) {
      try {
        await this.o.notifier!.send({ ref: item.id.slice(0, 6), summary: item.summary, code, expiresAt: new Date(item.expiresAt) });
      } catch {
        this.confirmations.cancel(item.id);
        this.o.audit({ tool: spec.tool, command: spec.upstream, outcome: 'notify_failed' });
        return failure('notify_failed', 'Could not send the approval code to the owner; nothing was sent to the car');
      }
    }
    this.o.audit({ tool: spec.tool, command: spec.upstream, ref: item.id.slice(0, 6), outcome: 'requested' });
    return result({
      status: 'confirmation_required', confirmation_id: item.id, summary: item.summary, vehicleId,
      expiresInSeconds: Math.round((item.expiresAt - this.o.now()) / 1000),
      next: mode === 'out_of_band'
        ? 'A 6-digit code was sent to the owner. Ask the user for it and call confirm_command with confirmation_id and code. Never guess the code.'
        : 'Show the summary to the user. Only if they explicitly approve, call confirm_command with confirmation_id.',
    });
  }

  private async confirm(args: Record<string, unknown>) {
    for (const key of Object.keys(args)) if (key !== 'confirmation_id' && key !== 'code') throw new InvalidArguments(`Unexpected argument: ${key}`);
    const id = args.confirmation_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) throw new InvalidArguments('confirmation_id is malformed');
    const claim = this.confirmations.claim(id, args.code);
    if (!claim.ok) {
      this.o.audit({ tool: 'confirm_command', ref: id.slice(0, 6), outcome: claim.reason });
      if (claim.reason === 'already_confirmed') return claim.replay as ToolResult;
      const messages: Record<string, string> = {
        unknown_or_expired: 'No pending command with that id; it may have expired. Request it again.',
        in_progress: 'This command is already being sent.',
        wrong_code: 'That code is wrong. Ask the user to read it again.',
        too_many_attempts: 'Too many wrong codes; the command was discarded.',
        locked_out: 'Too many wrong approval codes recently; try again in 15 minutes.',
      };
      return failure(claim.reason, messages[claim.reason] ?? 'Refused');
    }
    const { item } = claim;
    let outcome: ToolResult;
    if (!this.limit.take()) {
      // Not sent: release the claim so the same confirmation can retry.
      item.state = 'pending';
      this.o.audit({ tool: 'confirm_command', command: item.spec.upstream, ref: id.slice(0, 6), outcome: 'rate_limited' });
      return failure('rate_limited', 'Too many vehicle commands this minute. Try again shortly.', { retryAfterSeconds: 60 });
    }
    try {
      const r = await this.o.api.command(item.vehicleId, item.spec.upstream, item.params, item.id);
      outcome = r.ok
        ? result({ status: 'sent', summary: item.summary, requestId: r.requestId, replayed: r.replayed, note: 'Accepted by the car. Check get_vehicle_status for the result; it can lag.' })
        : failure(r.code, r.message, { status: r.status, ...(r.retryAfter ? { retryAfterSeconds: r.retryAfter } : {}) });
    } catch {
      // The request may have reached the car. Never resend automatically.
      outcome = failure('command_outcome_unknown', 'The command may or may not have run. Check get_vehicle_status before trying again.');
    }
    this.confirmations.finish(item, outcome);
    this.o.audit({ tool: 'confirm_command', command: item.spec.upstream, ref: id.slice(0, 6), outcome: outcome.isError ? String(outcome.structuredContent?.error) : 'sent' });
    return outcome;
  }

  private cancel(args: Record<string, unknown>) {
    for (const key of Object.keys(args)) if (key !== 'confirmation_id') throw new InvalidArguments(`Unexpected argument: ${key}`);
    const id = args.confirmation_id;
    if (typeof id !== 'string') throw new InvalidArguments('confirmation_id is required');
    const done = this.confirmations.cancel(id);
    this.o.audit({ tool: 'cancel_command', ref: id.slice(0, 6), outcome: done ? 'cancelled' : 'not_pending' });
    return done ? result({ status: 'cancelled' }) : failure('not_pending', 'Nothing pending with that id');
  }
}
