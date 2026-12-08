// A loopback stand-in for volta-api with synthetic fixtures. It mimics the
// documented contract in docs/API.md, including idempotent command replay.
import status from './fixtures/status.json';

export const DEVICE_TOKEN = 'fixture-device-token-not-real-0001';

export type FakeCommand = { vehicleId: number; name: string; params: unknown; key: string };

export function startFakeVolta(options: { failWith?: { status: number; code: string }; hang?: boolean } = {}) {
  const commands: FakeCommand[] = [];
  const receipts = new Map<string, unknown>();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== `Bearer ${DEVICE_TOKEN}`) return Response.json({ error: { code: 'unauthorized', message: 'bad device token' } }, { status: 401 });
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/v1/vehicles') return Response.json([{ id: 1, name: 'Volta', model: '3', trim: null, exteriorColor: null, vinSuffix: '000000', firmware: '2026.44.1', hasData: true }]);
      if (req.method === 'GET' && url.pathname === '/v1/vehicles/1/status') return Response.json(status);
      const m = url.pathname.match(/^\/v1\/vehicles\/(\d+)\/commands\/([a-z_]+)$/);
      if (req.method === 'POST' && m) {
        if (m[1] !== '1') return Response.json({ error: { code: 'not_found', message: 'Vehicle not found' } }, { status: 404 });
        const key = req.headers.get('idempotency-key') ?? '';
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) return Response.json({ error: { code: 'idempotency_key_required', message: 'missing key' } }, { status: 400 });
        if (receipts.has(key)) return Response.json(receipts.get(key), { headers: { 'Idempotency-Replayed': 'true' } });
        if (options.hang) await new Promise(() => {});
        if (options.failWith) return Response.json({ error: { code: options.failWith.code, message: 'fixture failure' } }, { status: options.failWith.status });
        commands.push({ vehicleId: 1, name: m[2]!, params: await req.json(), key });
        const body = { ok: true, command: m[2], requestId: `req-${commands.length}` };
        receipts.set(key, body);
        return Response.json(body, { headers: { 'X-Volta-Command-Mode': 'live' } });
      }
      return Response.json({ error: { code: 'not_found', message: 'no route' } }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, commands, stop: () => server.stop(true) };
}
