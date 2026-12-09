import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseEnvFile, settings } from '../src/config';
import { SecretStore, loadKey, matchesDigest, parseKey, sha256Hex } from '../src/secrets';

describe('encrypted state', () => {
  test('round-trips, is unreadable on disk, and uses 0600/0700', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'volta-mcp-')), 'data');
    const store = new SecretStore(dir, randomBytes(32));
    await store.save({ voltaDeviceToken: 'fixture-device-token-not-real-0001', bearerSha256: sha256Hex('b') });
    expect(await store.load()).toEqual({ voltaDeviceToken: 'fixture-device-token-not-real-0001', bearerSha256: sha256Hex('b') });
    expect(await readFile(store.path, 'utf8')).not.toContain('fixture-device-token');
    expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  test('a wrong key or tampering fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'volta-mcp-'));
    const key = randomBytes(32);
    await new SecretStore(dir, key).save({ voltaDeviceToken: 'fixture-device-token-not-real-0001' });
    expect(new SecretStore(dir, randomBytes(32)).load()).rejects.toThrow();
    const sealed = JSON.parse(await readFile(join(dir, 'state.enc'), 'utf8'));
    const data = Buffer.from(sealed.data, 'base64'); data[0]! ^= 1;
    await writeFile(join(dir, 'state.enc'), JSON.stringify({ ...sealed, data: data.toString('base64') }));
    expect(new SecretStore(dir, key).load()).rejects.toThrow();
  });

  test('missing state loads empty; keys must be 32 bytes', async () => {
    expect(await new SecretStore(await mkdtemp(join(tmpdir(), 'volta-mcp-')), randomBytes(32)).load()).toEqual({});
    expect(() => parseKey(randomBytes(16).toString('base64'))).toThrow();
    expect(() => parseKey(undefined)).toThrow();
  });

  test('bearer digest comparison', () => {
    expect(matchesDigest('secret', sha256Hex('secret'))).toBe(true);
    expect(matchesDigest('Secret', sha256Hex('secret'))).toBe(false);
    expect(matchesDigest('secret', undefined)).toBe(false);
    expect(matchesDigest('secret', 'zz')).toBe(false);
  });
});

describe('config', () => {
  const base = { VOLTA_API_URL: 'http://127.0.0.1:8081' };
  test('defaults: commands off, no location, nothing risky; chat confirmation locally, codes for serve', () => {
    const c = loadConfig(base, 'stdio');
    expect([c.hostname, c.port, c.commandsEnabled, c.confirmation, c.shareLocation, c.highRisk.size]).toEqual(['127.0.0.1', 8860, false, 'chat', false, 0]);
    expect(loadConfig(base, 'serve').confirmation).toBe('out_of_band');
    expect(loadConfig({ ...base, VOLTA_CONFIRMATION: 'out_of_band' }, 'stdio').confirmation).toBe('out_of_band');
  });
  test('refuses routable listen addresses, plain-HTTP remote APIs, bad zones and unknown high-risk names', () => {
    expect(() => loadConfig({}, 'cli')).toThrow('VOLTA_API_URL');
    expect(() => loadConfig({ ...base, VOLTA_MCP_LISTEN: '0.0.0.0:8860' }, 'serve')).toThrow();
    expect(() => loadConfig({ VOLTA_API_URL: 'http://192.0.2.10:8081' }, 'cli')).toThrow();
    expect(loadConfig({ VOLTA_API_URL: 'https://api.example.com' }, 'cli').apiUrl).toBe('https://api.example.com');
    expect(() => loadConfig({ ...base, VOLTA_COMMANDS_ENABLED: 'true', VOLTA_ENABLE_HIGH_RISK: 'erase_user_data' }, 'serve')).toThrow();
    expect(() => loadConfig({ ...base, VOLTA_ENABLE_HIGH_RISK: 'unlock_vehicle' }, 'serve')).toThrow();
    expect(loadConfig({ ...base, VOLTA_COMMANDS_ENABLED: 'true', VOLTA_ENABLE_HIGH_RISK: 'unlock_vehicle' }, 'serve').highRisk).toEqual(new Set(['unlock_vehicle']));
    expect(() => loadConfig({ ...base, VOLTA_SHARE_LOCATION: 'yes' }, 'cli')).toThrow();
    expect(() => loadConfig({ ...base, VOLTA_TIME_ZONE: 'Mars/Olympus' }, 'cli')).toThrow();
  });
  test('config.env parsing: comments, quotes, typos refused', () => {
    expect(parseEnvFile('# c\nVOLTA_API_URL="https://api.example.com"\n\nVOLTA_VEHICLE_ID=1\n')).toEqual({ VOLTA_API_URL: 'https://api.example.com', VOLTA_VEHICLE_ID: '1' });
    expect(() => parseEnvFile('VOLTA_COMANDS_ENABLED=true')).toThrow('unknown setting');
    expect(() => parseEnvFile('not a line')).toThrow();
  });
  test('the environment overrides config.env', async () => {
    const home = await mkdtemp(join(tmpdir(), 'volta-home-'));
    await writeFile(join(home, 'config.env'), 'VOLTA_API_URL=https://a.example.com\nVOLTA_VEHICLE_ID=1\n');
    const s = settings({ VOLTA_HOME: home, VOLTA_VEHICLE_ID: '2', PATH: '/bin' });
    expect([s.VOLTA_API_URL, s.VOLTA_VEHICLE_ID, s.PATH]).toEqual(['https://a.example.com', '2', undefined]);
  });
  test('the key file is created once with 0600 and reused', async () => {
    const home = join(await mkdtemp(join(tmpdir(), 'volta-home-')), 'h');
    expect(loadKey(home, undefined, false)).rejects.toThrow('volta pair');
    const a = await loadKey(home, undefined, true);
    expect((await stat(join(home, 'key'))).mode & 0o777).toBe(0o600);
    expect((await loadKey(home, undefined, false)).equals(a)).toBe(true);
    const env = randomBytes(32);
    expect((await loadKey(home, env.toString('base64'), false)).equals(env)).toBe(true);
  });
});
