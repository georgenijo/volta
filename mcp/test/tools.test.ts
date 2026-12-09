import { afterEach, describe, expect, test } from 'bun:test';
import { InvalidArguments, destination } from '../src/commands';
import { MemoryNotifier } from '../src/notify';
import { Tools, type AuditEvent, type ToolsOptions } from '../src/tools';
import { HttpVoltaApi } from '../src/volta';
import { DEVICE_TOKEN, startFakeVolta } from './fake-volta';

let fake: ReturnType<typeof startFakeVolta>;
afterEach(() => fake?.stop());

const NOW = Date.parse('2026-12-08T18:00:00.000Z');

function setup(overrides: Partial<ToolsOptions> = {}, fakeOptions: Parameters<typeof startFakeVolta>[0] = {}) {
  fake = startFakeVolta(fakeOptions);
  const notifier = new MemoryNotifier();
  const audit: AuditEvent[] = [];
  let now = NOW;
  const tools = new Tools({
    api: new HttpVoltaApi(fake.url, () => DEVICE_TOKEN),
    notifier, commandsEnabled: true, confirmation: 'out_of_band', highRisk: new Set(), shareLocation: false,
    defaultVehicleId: null, timeZone: 'America/Los_Angeles', now: () => now, audit: e => audit.push(e), ...overrides,
  });
  return { tools, notifier, audit, advance: (ms: number) => { now += ms; } };
}
const data = (r: { structuredContent?: Record<string, unknown> }) => r.structuredContent as Record<string, any>;

describe('reads', () => {
  test('status reports battery, range, charge, lock and climate without location or VIN', async () => {
    const { tools } = setup();
    const r = await tools.call('get_vehicle_status', {});
    expect(r.isError).toBeUndefined();
    const s = data(r);
    expect(s.battery).toEqual({ percent: 72, usablePercent: 71, chargeLimitPercent: 80 });
    expect(s.range.ratedMiles).toBe(240);
    expect(s.charging.state).toBe('disconnected');
    expect(s.security).toEqual({ locked: true, sentryMode: false });
    expect(s.climate.on).toBe(false);
    expect(s.dataAgeSeconds).toBe(300);
    const text = r.content[0]!.text;
    expect(text).not.toContain('37.77');
    expect(text).not.toContain('Example Plaza');
    expect(text).not.toContain('XP7YGCEK0SB000000');
    expect(fake.commands).toHaveLength(0);
  });

  test('location is off by default and not even listed', async () => {
    const { tools } = setup();
    expect(tools.list().map(t => t.name)).not.toContain('get_vehicle_location');
    expect(data(await tools.call('get_vehicle_location', {})).error).toBe('unknown_tool');
  });

  test('location can be opted in', async () => {
    const { tools, audit } = setup({ shareLocation: true });
    const r = data(await tools.call('get_vehicle_location', { vehicle_id: 1 }));
    expect(r.location).toEqual({ latitude: 37.7793, longitude: -122.4193, placeName: 'Office', address: '1 Example Plaza, San Francisco, CA' });
    expect(r.dataAgeSeconds).toBe(1200);
    expect(JSON.stringify(audit)).not.toContain('37.77');
  });

  test('rejects unexpected arguments', async () => {
    const { tools } = setup();
    expect(data(await tools.call('get_vehicle_status', { vin: 'x' })).error).toBe('invalid_arguments');
  });
});

describe('commands need confirmation', () => {
  test('a command request sends nothing to the car and the code never reaches the model', async () => {
    const { tools, notifier } = setup();
    const r = await tools.call('lock_vehicle', {});
    const d = data(r);
    expect(d.status).toBe('confirmation_required');
    expect(fake.commands).toHaveLength(0);
    expect(notifier.sent).toHaveLength(1);
    expect(r.content[0]!.text).not.toContain(notifier.sent[0]!.code);
  });

  test('confirming with the out-of-band code sends exactly once, keyed by the confirmation id', async () => {
    const { tools, notifier } = setup();
    const d = data(await tools.call('set_charge_limit', { percent: 90 }));
    expect(d.summary).toBe('Set charge limit to 90%');
    const ok = data(await tools.call('confirm_command', { confirmation_id: d.confirmation_id, code: notifier.sent[0]!.code }));
    expect(ok.status).toBe('sent');
    expect(fake.commands).toEqual([{ vehicleId: 1, name: 'set_charge_limit', params: { percent: 90 }, key: d.confirmation_id }]);
    // A repeated confirm replays the stored result and sends nothing new.
    const again = data(await tools.call('confirm_command', { confirmation_id: d.confirmation_id, code: notifier.sent[0]!.code }));
    expect(again.status).toBe('sent');
    expect(fake.commands).toHaveLength(1);
  });

  test('a missing or wrong code is refused, and three wrong codes discard the command', async () => {
    const { tools, notifier } = setup();
    const id = data(await tools.call('start_climate', {})).confirmation_id;
    const wrong = notifier.sent[0]!.code === '000000' ? '111111' : '000000';
    expect(data(await tools.call('confirm_command', { confirmation_id: id })).error).toBe('wrong_code');
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: wrong })).error).toBe('wrong_code');
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: wrong })).error).toBe('too_many_attempts');
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: notifier.sent[0]!.code })).error).toBe('unknown_or_expired');
    expect(fake.commands).toHaveLength(0);
  });

  test('confirmations expire after two minutes', async () => {
    const { tools, notifier, advance } = setup();
    const id = data(await tools.call('stop_climate', {})).confirmation_id;
    advance(121_000);
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: notifier.sent[0]!.code })).error).toBe('unknown_or_expired');
    expect(fake.commands).toHaveLength(0);
  });

  test('chat mode confirms without a code, still in two steps', async () => {
    const { tools, notifier } = setup({ confirmation: 'chat' });
    const d = data(await tools.call('set_charge_limit', { percent: 90 }));
    expect(notifier.sent).toHaveLength(0);
    expect(fake.commands).toHaveLength(0);
    expect(data(await tools.call('confirm_command', { confirmation_id: d.confirmation_id })).status).toBe('sent');
    expect(fake.commands[0]).toMatchObject({ name: 'set_charge_limit', params: { percent: 90 } });
  });

  test('cancel discards a pending command', async () => {
    const { tools } = setup({ confirmation: 'chat' });
    const id = data(await tools.call('lock_vehicle', {})).confirmation_id;
    expect(data(await tools.call('cancel_command', { confirmation_id: id })).status).toBe('cancelled');
    expect(data(await tools.call('confirm_command', { confirmation_id: id })).error).toBe('unknown_or_expired');
    expect(fake.commands).toHaveLength(0);
  });

  test('a failed notification sends nothing and leaves nothing pending', async () => {
    const { tools, notifier } = setup();
    notifier.fail = true;
    expect(data(await tools.call('lock_vehicle', {})).error).toBe('notify_failed');
    expect(fake.commands).toHaveLength(0);
  });

  test('pending commands are capped', async () => {
    const { tools } = setup({ confirmation: 'chat' });
    for (let i = 0; i < 5; i++) expect(data(await tools.call('lock_vehicle', {})).status).toBe('confirmation_required');
    expect(data(await tools.call('lock_vehicle', {})).error).toBe('invalid_arguments');
  });

  test('commands sent upstream are rate limited per minute', async () => {
    const { tools } = setup({ confirmation: 'chat', commandsPerMinute: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(data(await tools.call('lock_vehicle', {})).confirmation_id);
    expect(data(await tools.call('confirm_command', { confirmation_id: ids[0] })).status).toBe('sent');
    expect(data(await tools.call('confirm_command', { confirmation_id: ids[1] })).status).toBe('sent');
    expect(data(await tools.call('confirm_command', { confirmation_id: ids[2] })).error).toBe('rate_limited');
    expect(fake.commands).toHaveLength(2);
  });
});

describe('validation', () => {
  test.each([
    ['set_charge_limit', { percent: 49 }],
    ['set_charge_limit', { percent: 80.5 }],
    ['set_cabin_temperature', { celsius: 40 }],
    ['lock_vehicle', { force: true }],
    ['lock_vehicle', { vehicle_id: 0 }],
  ])('%s rejects %j', async (tool, args) => {
    const { tools, notifier } = setup();
    expect(data(await tools.call(tool, args)).error).toBe('invalid_arguments');
    expect(notifier.sent).toHaveLength(0);
  });

  test('destination text is normalised and bounded (for when send_destination ships)', () => {
    expect(destination({ destination: '  1 Ferry Building,\n San Francisco ' })).toEqual({ destination: '1 Ferry Building, San Francisco' });
    for (const bad of ['ab', 'x'.repeat(301), 'Main St\u0000', 'Main\u202eSt', 42]) expect(() => destination({ destination: bad })).toThrow(InvalidArguments);
    expect(() => destination({ destination: 'Main St', extra: 1 })).toThrow(InvalidArguments);
  });

  test('cancel_command rejects extra arguments', async () => {
    const { tools } = setup({ confirmation: 'chat' });
    expect(data(await tools.call('cancel_command', { confirmation_id: 'x', force: true })).error).toBe('invalid_arguments');
  });
});

describe('commands whose upstream does not exist yet', () => {
  test('send_destination and remote_start are never offered, even when enabled', async () => {
    const { tools } = setup({ highRisk: new Set(['remote_start']) });
    const names = tools.list().map(t => t.name);
    expect(names).not.toContain('send_destination');
    expect(names).not.toContain('remote_start');
    expect(data(await tools.call('send_destination', { destination: 'Ferry Building' })).error).toBe('unknown_tool');
  });
});

describe('brute-force protection', () => {
  test('command requests are limited to 10 per 10 minutes', async () => {
    const { tools, advance } = setup({ confirmation: 'chat' });
    for (let i = 0; i < 10; i++) {
      const id = data(await tools.call('lock_vehicle', {})).confirmation_id;
      await tools.call('cancel_command', { confirmation_id: id });
    }
    expect(data(await tools.call('lock_vehicle', {})).error).toBe('rate_limited');
    advance(10 * 60_000 + 1);
    expect(data(await tools.call('lock_vehicle', {})).status).toBe('confirmation_required');
  });

  test('five wrong codes across confirmations lock out new requests and confirms for 15 minutes', async () => {
    const { tools, notifier, advance } = setup();
    const wrongFor = (i: number) => notifier.sent[i]!.code === '000000' ? '111111' : '000000';
    const a = data(await tools.call('lock_vehicle', {})).confirmation_id;
    const b = data(await tools.call('start_climate', {})).confirmation_id;
    const c = data(await tools.call('stop_climate', {})).confirmation_id;
    for (const [id, i, n] of [[a, 0, 2], [b, 1, 2], [c, 2, 1]] as const) {
      for (let k = 0; k < n; k++) expect(data(await tools.call('confirm_command', { confirmation_id: id, code: wrongFor(i) })).error).toBe('wrong_code');
    }
    // Even the right code is refused now, and no new code is sent.
    expect(data(await tools.call('confirm_command', { confirmation_id: c, code: notifier.sent[2]!.code })).error).toBe('locked_out');
    expect(data(await tools.call('set_charge_limit', { percent: 80 })).error).toBe('locked_out');
    expect(notifier.sent).toHaveLength(3);
    expect(fake.commands).toHaveLength(0);
    advance(15 * 60_000 + 1);
    expect(data(await tools.call('set_charge_limit', { percent: 80 })).status).toBe('confirmation_required');
  });
});

describe('lockout edge cases', () => {
  test('refusals for lockout or too many pending do not spend the request budget', async () => {
    const { tools, advance } = setup({ confirmation: 'chat' });
    for (let i = 0; i < 5; i++) expect(data(await tools.call('lock_vehicle', {})).status).toBe('confirmation_required');
    for (let i = 0; i < 20; i++) expect(data(await tools.call('lock_vehicle', {})).error).toBe('invalid_arguments');
    advance(120_001); // the five pending requests expire
    for (let i = 0; i < 5; i++) expect(data(await tools.call('lock_vehicle', {})).status).toBe('confirmation_required');
  });

  test('missing or malformed codes do not count toward the global lockout', async () => {
    const { tools, notifier } = setup();
    for (let round = 0; round < 3; round++) {
      const id = data(await tools.call('lock_vehicle', {})).confirmation_id;
      for (const code of [undefined, 'abc']) expect(data(await tools.call('confirm_command', { confirmation_id: id, ...(code ? { code } : {}) })).error).toBe('wrong_code');
      await tools.call('cancel_command', { confirmation_id: id });
    }
    const id = data(await tools.call('lock_vehicle', {})).confirmation_id;
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: notifier.sent.at(-1)!.code })).status).toBe('sent');
  });
});

describe('high-risk commands', () => {
  test('unlock, trunk, frunk and remote start are off by default', async () => {
    const { tools } = setup();
    const names = tools.list().map(t => t.name);
    for (const name of ['unlock_vehicle', 'open_trunk', 'open_frunk', 'remote_start']) {
      expect(names).not.toContain(name);
      expect(data(await tools.call(name, {})).error).toBe('unknown_tool');
    }
  });

  test('an enabled high-risk command always needs the out-of-band code, even in chat mode', async () => {
    const { tools, notifier } = setup({ confirmation: 'chat', highRisk: new Set(['unlock_vehicle']) });
    const id = data(await tools.call('unlock_vehicle', {})).confirmation_id;
    expect(notifier.sent).toHaveLength(1);
    expect(data(await tools.call('confirm_command', { confirmation_id: id })).error).toBe('wrong_code');
    expect(data(await tools.call('confirm_command', { confirmation_id: id, code: notifier.sent[0]!.code })).status).toBe('sent');
    expect(fake.commands[0]!.name).toBe('unlock');
  });

  test('high-risk commands cannot be enabled without a notifier', () => {
    expect(() => new Tools({ api: {} as never, commandsEnabled: true, notifier: null, confirmation: 'chat', highRisk: new Set(['open_trunk']), shareLocation: false, defaultVehicleId: null, now: Date.now, audit: () => {} })).toThrow();
  });
});

describe('upstream outcomes', () => {
  test('volta-api refusals are passed through without retrying', async () => {
    const { tools } = setup({ confirmation: 'chat' }, { failWith: { status: 409, code: 'command_scope_required' } });
    const id = data(await tools.call('lock_vehicle', {})).confirmation_id;
    const r = data(await tools.call('confirm_command', { confirmation_id: id }));
    expect(r.error).toBe('command_scope_required');
    expect(r.status).toBe(409);
  });

  test('a transport failure after sending is reported as unknown, never resent', async () => {
    const { tools } = setup({ confirmation: 'chat' });
    const id = data(await tools.call('lock_vehicle', { vehicle_id: 1 })).confirmation_id;
    fake.stop();
    expect(data(await tools.call('confirm_command', { confirmation_id: id })).error).toBe('command_outcome_unknown');
    expect(data(await tools.call('confirm_command', { confirmation_id: id })).error).toBe('command_outcome_unknown');
  });

  test('the audit log carries no command parameters or full ids', async () => {
    const { tools, audit } = setup({ confirmation: 'chat' });
    const id = data(await tools.call('set_cabin_temperature', { celsius: 21.5 })).confirmation_id;
    await tools.call('confirm_command', { confirmation_id: id });
    expect(audit.map(a => a.outcome)).toEqual(['requested', 'sent']);
    expect(JSON.stringify(audit)).not.toContain('21.5');
    expect(JSON.stringify(audit)).not.toContain(id);
  });
});

describe('read-only mode', () => {
  test('with commands off, only read tools exist and no notifier is needed', async () => {
    const { tools } = setup({ commandsEnabled: false, notifier: null });
    expect(tools.list().every(t => t.annotations.readOnlyHint)).toBe(true);
    expect(tools.list().map(t => t.name)).not.toContain('confirm_command');
    for (const name of ['lock_vehicle', 'send_destination', 'confirm_command', 'cancel_command']) {
      expect(data(await tools.call(name, { confirmation_id: 'x' })).error).toBe('unknown_tool');
    }
    expect(fake.commands).toHaveLength(0);
  });
});

describe('history', () => {
  test('summary passes range and time zone; defaults to 7 days', async () => {
    const { tools } = setup();
    const d = data(await tools.call('get_activity_summary', {}));
    expect(d.distanceKm).toBe(212.4);
    expect(fake.reads).toEqual(['/v1/vehicles/1/summary?range=7d&tz=America%2FLos_Angeles']);
    expect(data(await tools.call('get_activity_summary', { range: 'year' })).error).toBe('invalid_arguments');
  });

  test('drives and charges drop addresses and coordinates unless location is shared', async () => {
    const { tools } = setup();
    const drives = data(await tools.call('get_recent_drives', { limit: 5, from: '2026-12-01' }));
    expect(fake.reads[0]).toBe('/v1/vehicles/1/drives?limit=5&from=2026-12-01T00%3A00%3A00.000Z');
    expect(drives.items[0].distanceKm).toBe(52.1);
    const charges = await tools.call('get_recent_charges', {});
    const text = JSON.stringify(drives) + charges.content[0]!.text;
    for (const leak of ['Example', '37.77', '37.44', '-122.4', '-122.1', 'Office', 'San Francisco', 'Palo Alto', 'futureField', '_cursorStart', 'route', 'path']) expect(text).not.toContain(leak);
    expect(Object.keys(drives.items[0]).sort()).toEqual(['avgSpeedKph', 'distanceKm', 'durationMin', 'efficiencyWhPerKm', 'end', 'endBatteryLevel', 'energyUsedKwh', 'id', 'maxSpeedKph', 'outsideTempAvgC', 'ratedWhPerKm', 'start', 'startBatteryLevel']);
    expect(data(charges).items[0].energyAddedKwh).toBe(17.5);
  });

  test('with location shared, addresses come through', async () => {
    const { tools } = setup({ shareLocation: true });
    const charge = data(await tools.call('get_recent_charges', {})).items[0];
    expect([charge.placeName, charge.latitude]).toEqual(['Office', 37.7793]);
    const drive = data(await tools.call('get_recent_drives', {})).items[0];
    expect([drive.startCity, drive.endLatitude, drive.path, drive.route, drive.futureField]).toEqual(['San Francisco', 37.4419, undefined, undefined, undefined]);
  });

  test('list arguments are validated before any request', async () => {
    const { tools } = setup();
    for (const args of [{ limit: 0 }, { limit: 26 }, { limit: 2.5 }, { from: 'yesterday' }, { from: '2026-12-08', to: '2026-12-01' }, { sort: 'asc' }]) {
      expect(data(await tools.call('get_recent_drives', args)).error).toBe('invalid_arguments');
    }
    expect(fake.reads).toHaveLength(0);
  });

  test('battery, records and mileage', async () => {
    const { tools } = setup();
    const battery = data(await tools.call('get_battery_health', {}));
    expect(battery.healthPercent).toBe(94.6);
    // volta-api sends history newest first; the latest 24 days are kept.
    expect([battery.history.length, battery.history[0].date, battery.history[23].date]).toEqual([24, '2026-12-01', '2026-11-08']);
    expect(data(await tools.call('get_records', {})).drives.longestKm.value).toBe(431.2);
    expect(data(await tools.call('get_mileage', { bucket: 'week' })).items[0].driveCount).toBe(51);
    expect(fake.reads).toEqual(['/v1/vehicles/1/battery', '/v1/vehicles/1/records?tz=America%2FLos_Angeles', '/v1/vehicles/1/mileage?bucket=week']);
  });
});
