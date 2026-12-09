// Runs the real `volta` entrypoint against the loopback fake volta-api.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAIRING_CODE, startFakeVolta } from './fake-volta';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let fake: ReturnType<typeof startFakeVolta>;
let home: string;

async function volta(args: string[], options: { env?: Record<string, string>; stdin?: string } = {}) {
  const proc = Bun.spawn(['bun', MAIN, ...args], {
    env: { PATH: process.env.PATH!, HOME: home, VOLTA_HOME: home, ...options.env },
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

beforeAll(async () => {
  fake = startFakeVolta();
  home = join(await mkdtemp(join(tmpdir(), 'volta-cli-')), 'home');
});
afterAll(() => fake.stop());

describe('volta CLI', () => {
  test('setup and pair store an encrypted token and a 0600 key', async () => {
    expect((await volta(['status'])).stderr).toContain('volta setup');
    expect((await volta(['setup', fake.url])).code).toBe(0);
    const bad = await volta(['pair', 'ZZZZZZZZ']);
    expect([bad.code, bad.stderr.includes('invalid_pairing_code')]).toEqual([1, true]);
    const ok = await volta(['pair', PAIRING_CODE.toLowerCase(), '--name', 'test laptop']);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('revoke 7');
    expect(await readFile(join(home, 'state.enc'), 'utf8')).not.toContain('fixture-device-token');
    expect((await stat(join(home, 'key'))).mode & 0o777).toBe(0o600);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
  });

  test('status prints one line, or JSON with --json', async () => {
    const line = await volta(['status'], { env: { VOLTA_TIME_ZONE: 'America/Los_Angeles' } });
    expect(line.stdout.trim()).toMatch(/^72% \(240 mi\), disconnected, locked, climate off, asleep — data \d+ (min|h) ago$/);
    const json = JSON.parse((await volta(['status', '--json'])).stdout);
    expect(json.battery.percent).toBe(72);
  });

  test('history reads', async () => {
    expect(JSON.parse((await volta(['summary', '30d'])).stdout).driveCount).toBe(9);
    const drives = await volta(['drives', '3']);
    expect(JSON.parse(drives.stdout).items[0].id).toBe(42);
    expect(drives.stdout).not.toContain('Example');
    expect((await volta(['drives', '99'])).code).toBe(1);
  });

  test('location is refused unless enabled', async () => {
    expect((await volta(['location'])).stderr).toContain('VOLTA_SHARE_LOCATION');
    expect(JSON.parse((await volta(['location'], { env: { VOLTA_SHARE_LOCATION: 'true' } })).stdout).location.placeName).toBe('Office');
  });

  test('commands: off by default; need a terminal or --yes; send once', async () => {
    expect((await volta(['lock'])).stderr).toContain('VOLTA_COMMANDS_ENABLED');
    const on = { VOLTA_COMMANDS_ENABLED: 'true' };
    const noTty = await volta(['lock'], { env: on });
    expect([noTty.code, noTty.stderr.includes('--yes')]).toEqual([1, true]);
    expect(fake.commands).toHaveLength(0);
    const sent = await volta(['nav', 'Ferry', 'Building,', 'San', 'Francisco', '--yes'], { env: on });
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.stdout).status).toBe('sent');
    expect(fake.commands.map(c => [c.name, c.params])).toEqual([['share_destination', { destination: 'Ferry Building, San Francisco' }]]);
    const audit = await readFile(join(home, 'audit.jsonl'), 'utf8');
    expect(audit).toContain('"via":"cli"');
    expect(audit).not.toContain('Ferry');
  });

  test('config.env typos fail loudly', async () => {
    const other = join(await mkdtemp(join(tmpdir(), 'volta-cli-')), 'h');
    await Bun.write(join(other, 'config.env'), 'VOLTA_API_URL=http://127.0.0.1:1\nVOLTA_SHARE_LOCATON=true\n');
    const r = await volta(['status'], { env: { VOLTA_HOME: other } });
    expect([r.code, r.stderr.includes('unknown setting VOLTA_SHARE_LOCATON')]).toEqual([1, true]);
  });

  test('volta mcp speaks MCP over stdio', async () => {
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_records', arguments: {} } },
    ].map(m => JSON.stringify(m)).join('\n') + '\n';
    const r = await volta(['mcp'], { stdin: lines });
    const replies = r.stdout.trim().split('\n').map(l => JSON.parse(l));
    expect(replies.map(x => x.id)).toEqual([1, 2]);
    expect(replies[1].result.structuredContent.driveCount).toBe(120);
  });

  test('new-bearer never overwrites and stores only a hash', async () => {
    const file = join(home, 'bearer');
    expect((await volta(['new-bearer', file])).code).toBe(0);
    const bearer = (await readFile(file, 'utf8')).trim();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await volta(['new-bearer', file])).code).toBe(1);
    expect(await readFile(join(home, 'state.enc'), 'utf8')).not.toContain(bearer);
  });
});
