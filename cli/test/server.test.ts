import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MemoryNotifier } from '../src/notify';
import { sha256Hex } from '../src/secrets';
import { createHandler } from '../src/server';
import { Tools } from '../src/tools';
import { HttpVoltaApi } from '../src/volta';
import { DEVICE_TOKEN, startFakeVolta } from './fake-volta';

const BEARER = 'fixture-bearer-secret-not-real-000000000000';
const HOST = 'volta-mcp.example.ts.net';
let fake: ReturnType<typeof startFakeVolta>;
let handle: (r: Request) => Promise<Response>;

beforeAll(() => {
  fake = startFakeVolta();
  const tools = new Tools({ api: new HttpVoltaApi(fake.url, () => DEVICE_TOKEN), notifier: new MemoryNotifier(), commandsEnabled: true, confirmation: 'out_of_band', highRisk: new Set(), shareLocation: false, defaultVehicleId: null, now: Date.now, audit: () => {} });
  handle = createHandler({ tools, bearerSha256: () => sha256Hex(BEARER), allowedHosts: new Set([HOST]), allowedOrigins: new Set(['https://grok.example.com']), now: Date.now });
});
afterAll(() => fake.stop());

const headers = (extra: Record<string, string> = {}) => ({ Host: HOST, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${BEARER}`, ...extra });
const send = (init: RequestInit & { headers?: Record<string, string> }, path = '/mcp') =>
  handle(new Request(`https://${HOST}${path}`, { method: 'POST', ...init, headers: headers(init.headers) }));
const rpc = (body: unknown, extra: Record<string, string> = {}) => send({ body: JSON.stringify(body), headers: extra });

describe('transport security', () => {
  test('an unknown Host is refused (DNS rebinding)', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Host: 'attacker.example' })).status).toBe(403);
  });
  test('a disallowed browser Origin is refused; an allowed one passes', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { Origin: 'https://grok.example.com' })).status).toBe(200);
  });
  test('a missing or wrong bearer is 401', async () => {
    expect((await rpc({}, { Authorization: '' })).status).toBe(401);
    expect((await rpc({}, { Authorization: 'Bearer nope' })).status).toBe(401);
    expect((await rpc({}, { Authorization: `Basic ${BEARER}` })).status).toBe(401);
  });
  test('other paths are 404', async () => {
    expect((await send({ body: '{}' }, '/admin')).status).toBe(404);
  });
});

describe('protocol', () => {
  let session = '';

  test('initialize negotiates a version and issues a session', async () => {
    const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(r.status).toBe(200);
    session = r.headers.get('mcp-session-id') ?? '';
    expect(session.length).toBeGreaterThan(20);
    const body = await r.json() as any;
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.capabilities.tools).toBeDefined();
    const unknown = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json() as any;
    expect(unknown.result.protocolVersion).toBe('2025-11-25');
  });

  test('notifications are accepted with 202', async () => {
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': session })).status).toBe(202);
  });

  test('requests need a known session', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).status).toBe(400);
    expect((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'Mcp-Session-Id': 'nope' })).status).toBe(404);
  });

  test('tools/list and tools/call work end to end against the fake volta-api', async () => {
    const list = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'Mcp-Session-Id': session, 'MCP-Protocol-Version': '2025-06-18' })).json() as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(['list_vehicles', 'get_vehicle_status', 'get_activity_summary', 'get_recent_drives', 'get_recent_charges', 'get_battery_health', 'get_records', 'get_mileage', 'lock_vehicle', 'start_climate', 'stop_climate', 'set_cabin_temperature', 'start_charging', 'stop_charging', 'set_charge_limit', 'send_destination', 'confirm_command', 'cancel_command']);
    const call = await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_vehicle_status', arguments: {} } }, { 'Mcp-Session-Id': session })).json() as any;
    expect(call.result.structuredContent.battery.percent).toBe(72);
    const hidden = await (await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'unlock_vehicle', arguments: {} } }, { 'Mcp-Session-Id': session })).json() as any;
    expect(hidden.error.code).toBe(-32602);
    const missing = await (await rpc({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, { 'Mcp-Session-Id': session })).json() as any;
    expect(missing.error.code).toBe(-32601);
  });

  test('batches, bad JSON, wrong content type, bad versions and oversized bodies are rejected', async () => {
    const s = { 'Mcp-Session-Id': session };
    expect((await rpc([{ jsonrpc: '2.0', id: 1, method: 'ping' }], s)).status).toBe(400);
    expect((await send({ body: '{', headers: s })).status).toBe(400);
    expect((await send({ body: '{}', headers: { ...s, 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await send({ body: '{}', headers: { ...s, Accept: 'text/html' } })).status).toBe(406);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(70_000) }, s)).status).toBe(413);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { ...s, 'MCP-Protocol-Version': '1999-01-01' })).status).toBe(400);
  });

  test('GET has no stream; DELETE ends the session', async () => {
    expect((await send({ method: 'GET', headers: { 'Mcp-Session-Id': session } })).status).toBe(405);
    expect((await send({ method: 'DELETE', headers: { 'Mcp-Session-Id': session } })).status).toBe(204);
    expect((await rpc({ jsonrpc: '2.0', id: 8, method: 'ping' }, { 'Mcp-Session-Id': session })).status).toBe(404);
  });
});
