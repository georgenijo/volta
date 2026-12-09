// A loopback stand-in for volta-api with synthetic fixtures. It mimics the
// documented contract in docs/API.md, including idempotent command replay.
import history from './fixtures/history.json';
import status from './fixtures/status.json';

export const DEVICE_TOKEN = 'fixture-device-token-not-real-0001';
export const PAIRING_CODE = 'ABCDEFGH';

export type FakeCommand = { vehicleId: number; name: string; params: unknown; key: string };

export function startFakeVolta(options: { failWith?: { status: number; code: string }; hang?: boolean } = {}) {
  const commands: FakeCommand[] = [];
  const reads: string[] = [];
  const receipts = new Map<string, unknown>();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const url0 = new URL(req.url);
      if (req.method === 'POST' && url0.pathname === '/v1/auth/pair') {
        const body = await req.json() as { code?: string; deviceName?: string };
        if (body.code !== PAIRING_CODE || !body.deviceName) return Response.json({ error: { code: 'invalid_pairing_code', message: 'Pairing code is invalid or expired' } }, { status: 401 });
        return Response.json({ token: DEVICE_TOKEN, device: { id: 7, name: body.deviceName, createdAt: '2026-12-08T18:00:00.000Z', lastSeenAt: null } });
      }
      if (req.headers.get('authorization') !== `Bearer ${DEVICE_TOKEN}`) return Response.json({ error: { code: 'unauthorized', message: 'bad device token' } }, { status: 401 });
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/v1/vehicles') return Response.json([{ id: 1, name: 'Volta', model: '3', trim: null, exteriorColor: null, vinSuffix: '000000', firmware: '2026.44.1', hasData: true }]);
      if (req.method === 'GET' && url.pathname === '/v1/vehicles/1/status') return Response.json(status);
      const h = url.pathname.match(/^\/v1\/vehicles\/1\/(summary|drives|charges|battery|records|mileage)$/);
      if (req.method === 'GET' && h) { reads.push(url.pathname + url.search); return Response.json(history[h[1] as keyof typeof history]); }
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
  return { url: `http://127.0.0.1:${server.port}`, commands, reads, stop: () => server.stop(true) };
}
