// Runs the real volta-mcp entrypoint against the loopback fake volta-api.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAIRING_CODE, startFakeVolta } from './fake-volta';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let fake: ReturnType<typeof startFakeVolta>;
let home: string;

function spawn(args: string[], env: Record<string, string> = {}) {
  return Bun.spawn(['bun', MAIN, ...args], { env: { PATH: process.env.PATH!, HOME: home, VOLTA_HOME: home, ...env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
}
async function run(args: string[], env: Record<string, string> = {}) {
  const proc = spawn(args, env);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

beforeAll(async () => {
  fake = startFakeVolta();
  home = join(await mkdtemp(join(tmpdir(), 'volta-mcp-')), 'home');
  await Bun.write(join(home, 'config.env'), `VOLTA_API_URL=${fake.url}\nVOLTA_MCP_LISTEN=127.0.0.1:18870\nVOLTA_MCP_ALLOWED_HOSTS=volta.example.ts.net:8862\n`);
});
afterAll(async () => { fake.stop(); await rm(join(home, '..'), { recursive: true, force: true }); });

describe('volta-mcp', () => {
  test('check before pairing exits 3 so the installer knows to pair', async () => {
    const r = await run(['check']);
    expect([r.code, r.stderr.includes('Not paired')]).toEqual([3, true]);
  });

  test('pair stores an encrypted token and a 0600 key; a bad code fails', async () => {
    const bad = await run(['pair', 'ZZZZZZZZ']);
    expect([bad.code, bad.stderr.includes('invalid_pairing_code')]).toEqual([1, true]);
    const ok = await run(['pair', PAIRING_CODE.toLowerCase()]);
    expect([ok.code, ok.stdout.includes('device 7')]).toEqual([0, true]);
    expect(await readFile(join(home, 'state.enc'), 'utf8')).not.toContain('fixture-device-token');
    expect((await stat(join(home, 'key'))).mode & 0o777).toBe(0o600);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
  });

  test('check reads status through volta-api', async () => {
    const r = await run(['check']);
    expect(r.stdout).toMatch(/^OK: vehicle 1, battery 72%, asleep, data \d+ min old/);
  });

  test('serve refuses to start without a bearer', async () => {
    const r = await run(['serve']);
    expect([r.code, r.stderr.includes('new-bearer')]).toEqual([1, true]);
  });

  test('new-bearer leaves no token file when it cannot store the hash', async () => {
    const file = join(home, 'orphan-bearer');
    const r = await run(['new-bearer', file], { VOLTA_ENCRYPTION_KEY: 'not-a-key' });
    expect(r.code).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  test('new-bearer never overwrites and stores only a hash; serve then answers MCP', async () => {
    const file = join(home, 'grok-bearer');
    expect((await run(['new-bearer', file])).code).toBe(0);
    expect((await run(['new-bearer', file])).code).toBe(1);
    const bearer = (await readFile(file, 'utf8')).trim();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(home, 'state.enc'), 'utf8')).not.toContain(bearer);

    const proc = spawn(['serve']);
    try {
      const url = 'http://127.0.0.1:18870/mcp';
      let up = false;
      for (let i = 0; i < 50 && !up; i++) { try { await fetch(url); up = true; } catch { await Bun.sleep(100); } }
      const post = (body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearer}`, ...headers } });
      expect((await post({}, { Authorization: 'Bearer wrong' })).status).toBe(401);
      const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
      const session = init.headers.get('mcp-session-id')!;
      const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'Mcp-Session-Id': session })).json() as any;
      const names = list.result.tools.map((t: any) => t.name);
      expect(names).toContain('get_activity_summary');
      expect(names.every((n: string) => n.startsWith('get_') || n === 'list_vehicles')).toBe(true); // read-only by default
      // The tailnet name from config is accepted as Host; a stranger is not.
      expect((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { 'Mcp-Session-Id': session, Host: 'volta.example.ts.net:8862' })).status).toBe(200);
      expect((await post({ jsonrpc: '2.0', id: 4, method: 'ping' }, { 'Mcp-Session-Id': session, Host: 'evil.example:8862' })).status).toBe(403);
    } finally { proc.kill(); await proc.exited; }
  });

  test('config.env typos fail loudly', async () => {
    const other = join(await mkdtemp(join(tmpdir(), 'volta-mcp-')), 'h');
    await Bun.write(join(other, 'config.env'), `VOLTA_API_URL=${fake.url}\nVOLTA_SHARE_LOCATON=true\n`);
    const r = await run(['check'], { VOLTA_HOME: other });
    expect([r.code, r.stderr.includes('unknown setting VOLTA_SHARE_LOCATON')]).toEqual([1, true]);
  });
});
