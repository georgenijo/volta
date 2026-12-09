import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { serveStdio } from '../src/stdio';
import { Tools } from '../src/tools';
import { HttpVoltaApi } from '../src/volta';
import { DEVICE_TOKEN, startFakeVolta } from './fake-volta';

let fake: ReturnType<typeof startFakeVolta>;
beforeAll(() => { fake = startFakeVolta(); });
afterAll(() => fake.stop());

test('stdio: one JSON-RPC message per line in, one per line out', async () => {
  const tools = new Tools({ api: new HttpVoltaApi(fake.url, () => DEVICE_TOKEN), commandsEnabled: false, notifier: null, confirmation: 'chat', highRisk: new Set(), shareLocation: false, defaultVehicleId: null, now: Date.now, audit: () => {} });
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk; });
  const done = serveStdio(tools, input, output);
  const send = (m: unknown) => input.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_vehicle_status', arguments: {} } });
  input.write('not json\n');
  send([{ jsonrpc: '2.0', id: 3, method: 'ping' }]);
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lock_vehicle', arguments: {} } });
  input.end();
  await done;
  const replies = text.trim().split('\n').map(l => JSON.parse(l));
  const byId = new Map(replies.filter(r => r.id != null).map(r => [r.id, r]));
  expect(byId.get(1).result.protocolVersion).toBe('2025-06-18');
  expect(byId.get(2).result.structuredContent.battery.percent).toBe(72);
  expect(byId.get(4).error.code).toBe(-32602); // commands are off
  expect(replies.filter(r => r.id === null).map(r => r.error.code).sort()).toEqual([-32700, -32600].sort());
  expect(replies).toHaveLength(5); // the notification got no reply
});
