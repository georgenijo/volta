import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config';
import { SecretStore, matchesDigest, parseKey, sha256Hex } from '../src/secrets';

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
  const base = { VOLTA_MCP_DATA_DIR: '/tmp/x' };
  test('defaults are loopback, out-of-band confirmation, nothing risky, no location', () => {
    const c = loadConfig(base);
    expect([c.hostname, c.port, c.commandsEnabled, c.confirmation, c.shareLocation, c.highRisk.size]).toEqual(['127.0.0.1', 8860, false, 'out_of_band', false, 0]);
  });
  test('refuses routable listen addresses, plain-HTTP remote APIs and unknown high-risk names', () => {
    expect(() => loadConfig({ ...base, VOLTA_MCP_LISTEN: '0.0.0.0:8860' })).toThrow();
    expect(() => loadConfig({ ...base, VOLTA_API_URL: 'http://192.0.2.10:8081' })).toThrow();
    expect(loadConfig({ ...base, VOLTA_API_URL: 'https://api.example.com' }).apiUrl).toBe('https://api.example.com');
    expect(() => loadConfig({ ...base, VOLTA_MCP_COMMANDS_ENABLED: 'true', VOLTA_MCP_ENABLE_HIGH_RISK: 'erase_user_data' })).toThrow();
    expect(() => loadConfig({ ...base, VOLTA_MCP_ENABLE_HIGH_RISK: 'unlock_vehicle' })).toThrow();
    expect(loadConfig({ ...base, VOLTA_MCP_COMMANDS_ENABLED: 'true', VOLTA_MCP_ENABLE_HIGH_RISK: 'unlock_vehicle' }).highRisk).toEqual(new Set(['unlock_vehicle']));
    expect(() => loadConfig({ ...base, VOLTA_MCP_SHARE_LOCATION: 'yes' })).toThrow();
  });
});
