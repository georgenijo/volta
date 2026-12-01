import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { ServiceLog } from '../src/service';
import { AppleVerifier } from '../src/apple';
import { Auth } from '../src/auth';
import { createApp } from '../src/app';
import { connect } from '../src/db';
import { Telemetry } from '../src/telemetry';
import { telemetryDriveId } from '../src/fleet-drives';
import { SpeedEfficiencyHistory } from '../src/speed-efficiency';

const url = process.env.TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/volta_test' || !['127.0.0.1','localhost'].includes(new URL(url).hostname)) throw new Error('Tests require an isolated localhost database named volta_test. Run bun run test:local.');
const owner = connect(url, false, 120000), reader = connect(process.env.TESLAMATE_DATABASE_URL!, true), authDb = connect(process.env.AUTH_DATABASE_URL!);
const auth = new Auth(authDb), telemetry = new Telemetry(reader, 'USD');
let logs: object[] = [], token = '';
const app = createApp(auth, telemetry, entry => logs.push(entry), null, null, new ServiceLog(authDb), null, new SpeedEfficiencyHistory(reader));
const request = (path: string, options: RequestInit = {}, authenticated = true) => app.request(path, { ...options, headers: { ...(authenticated ? { Authorization: `Bearer ${token}` } : {}), ...options.headers } });
const json = async (path: string) => { const response = await request(path); const body = await response.json(); if (response.status !== 200) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`); return body as any; };
const pair = (code: string, name = 'Synthetic phone') => request('/v1/auth/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, deviceName: name }) }, false);
beforeAll(async () => { await owner`SELECT 1`; });
beforeEach(async () => {
  await owner`TRUNCATE public.charges, public.charging_processes, public.positions, public.drives, public.states, public.updates, public.cars, public.car_settings, public.addresses, public.geofences, volta.service_events, volta.service_items, volta.devices, volta.pairing_codes, volta.rate_limits, volta.apple_owners, volta.apple_enrollment, volta.apple_tokens RESTART IDENTITY CASCADE`;
  await owner.file(new URL('./fixtures.sql', import.meta.url));
  const response = await pair(await auth.createPairingCode());
  expect(response.status).toBe(200); token = (await response.json() as any).token; logs = [];
});
afterAll(async () => { await Promise.all([owner.end(), reader.end(), authDb.end()]); });

describe('pairing and authorization', () => {
  test('health is public and reports database timestamps', async () => {
    const r = await request('/v1/health', {}, false); expect(r.status).toBe(200);
    expect((await r.json() as any).teslamate.reachable).toBe(true);
  });
  test('all contracted private endpoints require a token', async () => {
    for (const path of ['/v1/me','/v1/vehicles','/v1/vehicles/1/status','/v1/vehicles/1/summary','/v1/vehicles/1/timeline','/v1/vehicles/1/drives','/v1/drives/1','/v1/vehicles/1/charges','/v1/charges/1','/v1/vehicles/1/idles','/v1/vehicles/1/battery','/v1/vehicles/1/mileage','/v1/vehicles/1/records','/v1/vehicles/1/speed-efficiency','/v1/vehicles/1/firmware','/v1/vehicles/1/places']) {
      const r = await request(path, {}, false); expect(r.status).toBe(401); expect((await r.json() as any).error.code).toBe('unauthorized');
    }
    expect((await request('/v1/vehicles/1/commands/wake', { method: 'POST' }, false)).status).toBe(401);
  });
  test('tokens are hashed, me updates lastSeenAt, revocation is immediate', async () => {
    const me = await json('/v1/me'); expect(me.name).toBe('Synthetic phone'); expect(me.lastSeenAt).toMatch(/Z$/);
    const [stored] = await owner`SELECT token_hash FROM volta.devices WHERE id = ${me.id}`;
    expect(Buffer.from(stored!.token_hash).equals(createHash('sha256').update(token).digest())).toBe(true);
    expect((await request('/v1/me', { method: 'DELETE' })).status).toBe(204);
    expect((await request('/v1/vehicles')).status).toBe(401); expect(await auth.devices()).toEqual([]);
  });
  test('single-use code is atomic under concurrent pairing', async () => {
    const code = await auth.createPairingCode(); expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const responses = await Promise.all([pair(code), pair(code)]);
    expect(responses.map(r => r.status).sort()).toEqual([200,401]);
  });
  test('expired codes and invalid codes cannot issue tokens', async () => {
    const code = await auth.createPairingCode(); await owner`UPDATE volta.pairing_codes SET expires_at = now() - interval '1 second'`;
    expect((await pair(code)).status).toBe(401); expect((await pair('AAAAAAAA')).status).toBe(401);
  });
  test('rate limit persists across Auth instances; spoofed client headers do not bypass it', async () => {
    await owner`DELETE FROM volta.rate_limits`;
    for (let n=0; n<30; n++) expect((await pair('AAAAAAAA')).status).toBe(401);
    const r = await request('/v1/auth/pair', { method: 'POST', headers: { 'X-Forwarded-For':'1.2.3.4' }, body: '{"code":"AAAAAAAA","deviceName":"Phone"}' }, false);
    expect(r.status).toBe(429); expect((await r.json() as any).error.code).toBe('rate_limited');
    await expect(new Auth(authDb).pair({ code: await auth.createPairingCode(), deviceName: 'Phone' })).rejects.toMatchObject({ status:429 });
    await owner`UPDATE volta.rate_limits SET window_start = now() - interval '11 minutes'`;
    expect((await pair(await auth.createPairingCode())).status).toBe(200);
  });
  test('malformed JSON, oversized body and invalid names receive envelope errors', async () => {
    expect((await request('/v1/auth/pair', { method:'POST', body:'{' }, false)).status).toBe(400);
    expect((await pair(await auth.createPairingCode(), ' ')).status).toBe(400);
    const r = await request('/v1/auth/pair', { method:'POST', body: 'a'.repeat(4097) }, false);
    expect(r.status).toBe(413); expect((await r.json() as any).error.code).toBe('payload_too_large');
  });
  test('logs omit authorization, body, pairing code, queries and unmatched paths', async () => {
    const code = await auth.createPairingCode(); await pair(code);
    await request(`/v1/vehicles/1/drives?cursor=${token}`); await request(`/v1/not-a-route-${token}`);
    const rendered = JSON.stringify(logs); expect(rendered).not.toContain(token); expect(rendered).not.toContain(code);
  });
  test('running Bun entrypoint serves pairing and revocation over HTTP with sanitized logs', async () => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('probe') });
    const port = probe.port!; probe.stop(true);
    const child = Bun.spawn([process.execPath, 'src/index.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) }, stdout: 'pipe', stderr: 'pipe' });
    const base = `http://127.0.0.1:${port}`;
    let issued = '';
    try {
      let ready = false;
      for (let n=0;n<100;n++) {
        try { const r = await fetch(base+'/v1/health'); ready = r.ok; if (ready) break; } catch { }
        await Bun.sleep(20);
      }
      expect(ready).toBe(true);
      const response = await fetch(base+'/v1/auth/pair', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ code:await auth.createPairingCode(), deviceName:'HTTP fixture' }) });
      expect(response.status).toBe(200); issued = (await response.json() as any).token;
      const headers = { Authorization:`Bearer ${issued}` };
      const drives = await fetch(base+'/v1/vehicles/1/drives?limit=1', {headers}); expect(drives.status).toBe(200); expect((await drives.json() as any).items).toHaveLength(1);
      expect((await fetch(base+'/v1/me', {method:'DELETE',headers})).status).toBe(204);
      expect((await fetch(base+'/v1/vehicles', {headers})).status).toBe(401);
    } finally {
      child.kill('SIGTERM'); await child.exited;
      const out = await new Response(child.stdout).text(); expect(out).not.toContain(issued || 'never-issued-secret');
      expect(out).toContain('"event":"started"');
    }
  }, 10000);
  test('CLI pair/devices/revoke runs against the auth role', async () => {
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, 'src/cli.ts', ...args], { cwd: new URL('..', import.meta.url).pathname, stdout:'pipe', stderr:'pipe' });
      return { status: await child.exited, out: await new Response(child.stdout).text() };
    };
    const generated = await run('pair'); expect(generated.status).toBe(0); expect(generated.out).toMatch(/[A-HJ-NP-Z2-9]{8}/);
    const devices = await run('devices'); expect(devices.status).toBe(0); expect(JSON.parse(devices.out)).toHaveLength(1);
    const me = await json('/v1/me'); expect((await run('revoke', String(me.id))).status).toBe(0);
    expect((await request('/v1/me')).status).toBe(401); expect((await run('revoke', '999')).status).toBe(1);
  });
});

describe('Sign in with Apple', () => {
  const bundleId = 'com.example.volta';
  let signer: CryptoKey, stranger: CryptoKey, keys: ReturnType<typeof createLocalJWKSet>;
  let appleAuth: Auth, appleApp: ReturnType<typeof createApp>;
  beforeAll(async () => {
    const pair = await generateKeyPair('RS256'); signer = pair.privateKey;
    stranger = (await generateKeyPair('RS256')).privateKey;
    keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'synthetic', alg: 'RS256', use: 'sig' }] });
    appleAuth = new Auth(authDb, new AppleVerifier(bundleId, keys));
    appleApp = createApp(appleAuth, telemetry, entry => logs.push(entry));
  });
  // Each token is distinct: RS256 signatures are deterministic, so a random claim keeps repeats apart.
  const identity = (subject = 'synthetic.owner', change: { issuer?: string; audience?: string; issuedAt?: number; key?: CryptoKey; alg?: string } = {}) => {
    const now = Math.floor(Date.now() / 1000), issuedAt = change.issuedAt ?? now;
    return new SignJWT({ nonce: randomUUID() }).setProtectedHeader({ alg: change.alg ?? 'RS256', kid: 'synthetic' })
      .setIssuer(change.issuer ?? 'https://appleid.apple.com').setAudience(change.audience ?? bundleId).setSubject(subject)
      .setIssuedAt(issuedAt).setExpirationTime(issuedAt + 86400).sign(change.key ?? signer);
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}, target = appleApp) =>
    target.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const signIn = async (identityToken: string, deviceName = 'Synthetic Duo') => post('/v1/auth/apple', { identityToken, deviceName });
  const bearer = () => ({ Authorization: `Bearer ${token}` });
  const code = async (response: Response) => (await response.json() as any).error.code;

  test('is refused until the server is configured for it', async () => {
    const response = await post('/v1/auth/apple', { identityToken: await identity(), deviceName: 'Phone' }, {}, app);
    expect(response.status).toBe(501); expect(await code(response)).toBe('apple_sign_in_unavailable');
    expect((await post('/v1/auth/apple/link', { identityToken: await identity() }, bearer(), app)).status).toBe(501);
    expect(await json('/v1/auth/apple')).toEqual({ available: false, linked: false });
    expect(() => new AppleVerifier('not a bundle id')).toThrow();
  });
  test('an Apple Account that is not enrolled gets no token', async () => {
    const response = await signIn(await identity());
    expect(response.status).toBe(403); expect(await code(response)).toBe('apple_id_not_enrolled');
    expect(await owner`SELECT FROM volta.apple_owners`).toHaveLength(0);
    expect(await auth.devices()).toHaveLength(1);
  });
  test('an open enrollment enrolls one Apple Account, which then signs in without it', async () => {
    await appleAuth.openAppleEnrollment();
    const first = await signIn(await identity()); expect(first.status).toBe(200);
    const issued = await first.json() as any; expect(issued.device.name).toBe('Synthetic Duo');
    expect((await appleApp.request('/v1/me', { headers: { Authorization: `Bearer ${issued.token}` } })).status).toBe(200);
    const [stored] = await owner`SELECT subject_hash FROM volta.apple_owners`;
    expect(Buffer.from(stored!.subject_hash).equals(createHash('sha256').update('synthetic.owner').digest())).toBe(true);
    // The window is spent: another Apple Account is refused, the enrolled one is not.
    expect((await signIn(await identity('synthetic.stranger'))).status).toBe(403);
    expect((await signIn(await identity())).status).toBe(200);
    expect(await owner`SELECT FROM volta.apple_owners`).toHaveLength(1);
  });
  test('an enrolled sign-in leaves an open enrollment for the Apple Account it was opened for', async () => {
    await appleAuth.openAppleEnrollment(); expect((await signIn(await identity())).status).toBe(200);
    await appleAuth.openAppleEnrollment(); expect((await signIn(await identity())).status).toBe(200);
    expect((await signIn(await identity('synthetic.second'))).status).toBe(200);
    expect(await owner`SELECT FROM volta.apple_owners`).toHaveLength(2);
  });
  test('an expired enrollment enrolls nobody, and one window admits one of two concurrent Apple Accounts', async () => {
    await appleAuth.openAppleEnrollment(); await owner`UPDATE volta.apple_enrollment SET expires_at = now() - interval '1 second'`;
    expect((await signIn(await identity())).status).toBe(403);
    await appleAuth.openAppleEnrollment();
    const responses = await Promise.all([signIn(await identity('synthetic.a')), signIn(await identity('synthetic.b'))]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 403]);
  });
  test('an identity token is accepted once, even concurrently', async () => {
    await appleAuth.openAppleEnrollment(); expect((await signIn(await identity())).status).toBe(200);
    const once = await identity();
    const responses = await Promise.all([signIn(once), signIn(once)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
    const replay = await signIn(once); expect(replay.status).toBe(401); expect(await code(replay)).toBe('invalid_apple_token');
  });
  test('a used token is refused when its signature is spelled differently', async () => {
    // The last base64url character of an RS256 signature carries four unused bits.
    const respell = (identityToken: string) => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const value = alphabet.indexOf(identityToken.at(-1)!);
      return identityToken.slice(0, -1) + alphabet[value ^ 1];
    };
    await appleAuth.openAppleEnrollment();
    const used = await identity(); expect((await signIn(used)).status).toBe(200);
    expect(respell(used)).not.toBe(used);
    const again = await signIn(respell(used)); expect(again.status).toBe(401); expect(await code(again)).toBe('invalid_apple_token');
    const linked = await identity(); expect((await post('/v1/auth/apple/link', { identityToken: linked }, bearer())).status).toBe(204);
    expect((await post('/v1/auth/apple/link', { identityToken: respell(linked) }, bearer())).status).toBe(400);
    expect((await signIn(respell(linked))).status).toBe(401);
    // The respelled token is itself valid when it is the first use.
    expect((await signIn(respell(await identity()))).status).toBe(200);
    // A used token is remembered for longer than it can still verify (660 s plus whole-second rounding).
    const [kept] = await owner`SELECT min(extract(epoch FROM expires_at - now())) AS seconds FROM volta.apple_tokens`;
    expect(Number(kept!.seconds)).toBeGreaterThan(700);
  });
  test('two first sign-ins by the same Apple Account in one window both succeed', async () => {
    await appleAuth.openAppleEnrollment();
    const responses = await Promise.all([signIn(await identity()), signIn(await identity())]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect(await owner`SELECT FROM volta.apple_owners`).toHaveLength(1);
    expect((await signIn(await identity('synthetic.stranger'))).status).toBe(403);
  });
  test('tokens for another app, issuer, key or algorithm, and stale tokens, are refused', async () => {
    await appleAuth.openAppleEnrollment();
    const now = Math.floor(Date.now() / 1000);
    const forged = [
      await identity('synthetic.owner', { audience: 'com.example.other' }),
      await identity('synthetic.owner', { issuer: 'https://appleid.example.com' }),
      await identity('synthetic.owner', { key: stranger }),
      await identity('synthetic.owner', { issuedAt: now - 700 }),
      await identity('synthetic.owner', { issuedAt: now + 120 }),
      await new SignJWT({}).setProtectedHeader({ alg: 'HS256', kid: 'synthetic' }).setIssuer('https://appleid.apple.com').setAudience(bundleId).setSubject('synthetic.owner').setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode('a'.repeat(32))),
      `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'https://appleid.apple.com', aud: bundleId, sub: 'synthetic.owner', iat: now, exp: now + 300 })).toString('base64url')}.AA`,
      await identity(''),
    ];
    for (const identityToken of forged) {
      const response = await signIn(identityToken); expect(response.status).toBe(401); expect(await code(response)).toBe('invalid_apple_token');
    }
    // None of them spent the enrollment or created a device.
    expect(await owner`SELECT FROM volta.apple_enrollment`).toHaveLength(1);
    expect(await auth.devices()).toHaveLength(1);
  });
  test('malformed requests get envelope errors', async () => {
    for (const body of ['{', '[]', { identityToken: 'not-a-token', deviceName: 'Phone' }, { identityToken: await identity(), deviceName: ' ' }, { identityToken: await identity() }, { deviceName: 'Phone' }]) {
      const response = await post('/v1/auth/apple', body); expect(response.status).toBe(400); expect(await code(response)).toBe('invalid_input');
    }
    expect((await post('/v1/auth/apple', 'a'.repeat(4097))).status).toBe(413);
  });
  test('a failure to reach Apple is not reported as a bad token', async () => {
    const offline = createApp(new Auth(authDb, new AppleVerifier(bundleId, async () => { throw new Error('offline'); })), telemetry, () => {});
    const response = await post('/v1/auth/apple', { identityToken: await identity(), deviceName: 'Phone' }, {}, offline);
    expect(response.status).toBe(503); expect(await code(response)).toBe('apple_unreachable');
  });
  test('attempts are limited across Auth instances', async () => {
    for (let n = 0; n < 30; n++) expect((await signIn(await identity())).status).toBe(403);
    await appleAuth.openAppleEnrollment();
    const response = await signIn(await identity()); expect(response.status).toBe(429); expect(await code(response)).toBe('rate_limited');
    await expect(new Auth(authDb, new AppleVerifier(bundleId, keys)).appleSignIn({ identityToken: await identity(), deviceName: 'Phone' })).rejects.toMatchObject({ status: 429 });
    await owner`UPDATE volta.rate_limits SET window_start = now() - interval '11 minutes'`;
    expect((await signIn(await identity())).status).toBe(200);
    // Pairing has its own limit.
    expect((await owner`SELECT key FROM volta.rate_limits ORDER BY key`).map(r => r.key)).toEqual(['apple', 'pair']);
  });
  test('a paired device enrolls its Apple Account, and a bad token does not disconnect it', async () => {
    expect(await (await appleApp.request('/v1/auth/apple', { headers: bearer() })).json()).toEqual({ available: true, linked: false });
    expect((await post('/v1/auth/apple/link', { identityToken: await identity() })).status).toBe(401);
    const bad = await post('/v1/auth/apple/link', { identityToken: await identity('synthetic.owner', { key: stranger }) }, bearer());
    expect(bad.status).toBe(400); expect(await code(bad)).toBe('invalid_apple_token');
    expect((await post('/v1/auth/apple/link', {}, bearer())).status).toBe(400);
    const once = await identity();
    expect((await post('/v1/auth/apple/link', { identityToken: once }, bearer())).status).toBe(204);
    const replay = await post('/v1/auth/apple/link', { identityToken: once }, bearer()); expect(replay.status).toBe(400);
    expect((await post('/v1/auth/apple/link', { identityToken: await identity() }, bearer())).status).toBe(204);
    expect(await (await appleApp.request('/v1/auth/apple', { headers: bearer() })).json()).toEqual({ available: true, linked: true });
    expect((await appleApp.request('/v1/me', { headers: bearer() })).status).toBe(200);
    expect((await signIn(await identity())).status).toBe(200);
    expect((await signIn(await identity('synthetic.stranger'))).status).toBe(403);
    expect((await appleApp.request('/v1/auth/apple')).status).toBe(401);
  });
  test('logs carry neither the identity token nor the issued device token', async () => {
    await appleAuth.openAppleEnrollment(); const identityToken = await identity();
    const issued = (await (await signIn(identityToken)).json() as any).token;
    const rendered = JSON.stringify(logs); expect(rendered).toContain('/v1/auth/apple');
    expect(rendered).not.toContain(identityToken); expect(rendered).not.toContain(issued); expect(rendered).not.toContain('synthetic.owner');
  });
  test('CLI opens enrollment and forgets enrolled Apple Accounts', async () => {
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, 'src/cli.ts', ...args], { cwd: new URL('..', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe' });
      return { status: await child.exited, out: await new Response(child.stdout).text() };
    };
    expect((await run('apple-enroll')).status).toBe(0);
    const issued = await signIn(await identity()); expect(issued.status).toBe(200);
    const reset = await run('apple-reset'); expect(reset.status).toBe(0); expect(reset.out).toContain('Forgot 1 ');
    expect((await signIn(await identity())).status).toBe(403);
    // The device it signed in stays connected until it is revoked.
    expect((await appleApp.request('/v1/me', { headers: { Authorization: `Bearer ${(await issued.json() as any).token}` } })).status).toBe(200);
    expect((await run('apple-enroll', 'extra')).status).toBe(1);
  });
});

describe('metric telemetry contract', () => {
  test('charge coordinates use positions, then address coordinates, then null on list and detail', async () => {
    const check = async (latitude: number | null, longitude: number | null) => {
      const detail = await json('/v1/charges/1');
      const item = (await json('/v1/vehicles/1/charges')).items.find((r:any) => r.id === 1);
      for (const charge of [detail, item]) {
        expect(charge.latitude).toBe(latitude); expect(charge.longitude).toBe(longitude);
      }
    };
    await owner`UPDATE positions SET latitude=40.123456, longitude=-74.654321 WHERE id=6`;
    await check(40.123456, -74.654321);
    // v4.3.0 mandates position_id. Exercise the defensive fallback under a
    // nullable historical schema, restoring the upstream constraint afterward.
    await owner`ALTER TABLE charging_processes ALTER COLUMN position_id DROP NOT NULL`;
    try {
      await owner`UPDATE charging_processes SET position_id=NULL WHERE id=1`;
      await check(40, -74);
      await owner`UPDATE addresses SET latitude=NULL, longitude=NULL WHERE id=1`;
      await check(null, null); // Existing address/geofence names do not invent a point.
      await owner`UPDATE charging_processes SET address_id=NULL WHERE id=1`;
      await check(null, null);
    } finally {
      await owner`UPDATE charging_processes SET position_id=6 WHERE id=1`;
      await owner`ALTER TABLE charging_processes ALTER COLUMN position_id SET NOT NULL`;
    }
    await owner`UPDATE positions SET latitude=0, longitude=0 WHERE id=6`;
    await owner`UPDATE charging_processes SET position_id=6 WHERE id=1`;
    await check(0, 0); // Recorded zero is a valid coordinate.
  });
  test('idle coordinates use the ending drive or charge position, then bounded nearest observations', async () => {
    const idle = async (id = 2) => (await json('/v1/vehicles/1/idles')).items.find((r:any) => r.id === id);
    expect((await idle()).latitude).toBe(40.01); expect((await idle()).longitude).toBe(-74.01);
    expect((await idle(3)).latitude).toBe(40); // Gap after charge: its linked parking position.
    await owner`UPDATE drives SET end_position_id=NULL WHERE id=1`;
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude)
      SELECT 20,1,end_date+interval '1 minute',42,-72 FROM drives WHERE id=1`;
    expect((await idle()).latitude).toBe(40.01); // Exact unlinked drive point is nearest.
    await owner`UPDATE positions SET date=date-interval '20 minutes' WHERE id=3`;
    expect((await idle()).latitude).toBe(42); expect((await idle()).longitude).toBe(-72);
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude)
      SELECT 21,1,end_date-interval '1 minute',43,-73 FROM drives WHERE id=1`;
    expect((await idle()).latitude).toBe(43); // Equal distances choose earlier timestamp.
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude)
      SELECT 22,2,end_date,44,-74 FROM drives WHERE id=1`;
    expect((await idle()).latitude).toBe(43); // Another vehicle is never a fallback.
    await owner`DELETE FROM positions WHERE id IN (20,21)`;
    expect((await idle()).latitude).toBeNull(); expect((await idle()).longitude).toBeNull();
    const page = await json('/v1/vehicles/1/idles?limit=1');
    expect(page.items[0]._locationPositionId).toBeUndefined();
    const next = await json(`/v1/vehicles/1/idles?limit=1&cursor=${page.nextCursor}`);
    expect(next.items[0]).toHaveProperty('latitude'); expect(next.items[0]._locationPositionId).toBeUndefined();
  });
  test('batched idle fallback keeps each gap within its own observation window', async () => {
    await owner`UPDATE drives SET end_position_id=NULL WHERE id IN (1,2)`;
    await owner`UPDATE positions SET date=date+interval '30 minutes' WHERE id=5`;
    const gaps = async () => (await json('/v1/vehicles/1/idles')).items;
    const first = await gaps();
    expect(first.find((r:any)=>r.id===2)).toMatchObject({latitude:40.01,longitude:-74.01});
    expect(first.find((r:any)=>r.id===4)).toMatchObject({latitude:null,longitude:null});
    // Both gaps share the candidate range, but observations are local to each gap.
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude)
      SELECT 20,1,end_date-interval '1 minute',43,-73 FROM drives WHERE id=2`;
    const second = await gaps();
    expect(second.find((r:any)=>r.id===2)).toMatchObject({latitude:40.01,longitude:-74.01});
    expect(second.find((r:any)=>r.id===4)).toMatchObject({latitude:43,longitude:-73});
  });
  const summaryAt = async (instant: string, query = '', id = 2) => {
    const fixed = createApp(auth, new Telemetry(reader, 'USD', () => new Date(instant)), () => {});
    const r = await fixed.request(`/v1/vehicles/${id}/summary${query}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(200); return await r.json() as any;
  };
  test('summary today attributes New York evening to the local day and reports exact bounds', async () => {
    await owner.file(new URL('./summary-zone.sql', import.meta.url));
    const instant = '2026-07-02T03:59:59.000Z';
    const local = await summaryAt(instant, '?tz=America/New_York');
    expect(local.periodStart).toBe('2026-07-01T04:00:00.000Z'); expect(local.periodEnd).toBe(instant);
    expect(local.timeZone).toBe('America/New_York'); expect(local.driveCount).toBe(3);
    expect(local.distanceKm).toBe(60); expect(local.chargeCount).toBe(3); expect(local.energyAddedKwh).toBe(60); expect(local.chargeCost).toBe(6);
    const utc = await summaryAt(instant);
    expect(utc.periodStart).toBe('2026-07-02T00:00:00.000Z'); expect(utc.timeZone).toBe('UTC');
    expect(utc.distanceKm).toBe(50); expect(utc.chargeCount).toBe(2);
    expect(await summaryAt(instant, '?tz=UTC')).toEqual(utc);
    const midnight = await summaryAt('2026-07-02T04:00:00.000Z', '?tz=America/New_York');
    expect(midnight.periodStart).toBe(midnight.periodEnd); expect(midnight.driveCount).toBe(0); expect(midnight.chargeCount).toBe(0);
  });
  test('summary zone boundaries observe spring and fall DST for today and rolling ranges', async () => {
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude) VALUES(100,2,'2026-01-01',40,-74)`;
    for (const [instant, today, week, month] of [
      ['2026-03-09T03:59:59.000Z','2026-03-08T05:00:00.000Z','2026-03-02T04:59:59.000Z','2026-02-07T04:59:59.000Z'],
      ['2026-11-02T04:59:59.000Z','2026-11-01T04:00:00.000Z','2026-10-26T03:59:59.000Z','2026-10-03T03:59:59.000Z'],
    ] as const) {
      for (const [range, start] of [['today',today],['7d',week],['30d',month]] as const) {
        await owner`DELETE FROM drives WHERE car_id=2`; await owner`DELETE FROM charging_processes WHERE car_id=2`;
        const before = new Date(Date.parse(start)-1).toISOString();
        await owner`INSERT INTO drives(id,car_id,start_date,end_date,distance,duration_min) VALUES
          (100,2,${before},${start},1,1),(101,2,${start},${instant},10,1),(102,2,${instant},${instant},100,1)`;
        await owner`INSERT INTO charging_processes(id,car_id,position_id,start_date,end_date,duration_min,charge_energy_added) VALUES
          (100,2,100,${before},${start},1,1),(101,2,100,${start},${instant},1,10),(102,2,100,${instant},${instant},1,100)`;
        const result = await summaryAt(instant, `?range=${range}&tz=America/New_York`);
        expect(result.periodStart).toBe(start); expect(result.periodEnd).toBe(instant);
        expect(result.driveCount).toBe(1); expect(result.distanceKm).toBe(10); expect(result.chargeCount).toBe(1); expect(result.energyAddedKwh).toBe(10);
        const utc = await summaryAt(instant, `?range=${range}`);
        const expected = range === 'today' ? instant.slice(0,10)+'T00:00:00.000Z' : new Date(Date.parse(instant)-(range==='7d'?7:30)*86400000).toISOString();
        expect(utc.periodStart).toBe(expected); expect(utc.timeZone).toBe('UTC');
      }
    }
  });
  test('invalid summary zones return the standard 400 envelope', async () => {
    for (const tz of ['', 'Not/AZone', '+01:00', 'America/New_York\u0000', 'x'.repeat(101)]) {
      const r = await request(`/v1/vehicles/1/summary?tz=${encodeURIComponent(tz)}`);
      expect(r.status).toBe(400); expect(await r.json()).toEqual({ error: { code: 'invalid_input', message: 'tz must be an IANA time zone' } });
    }
  });
  test('summary IANA short names retain summer daylight saving offsets', async () => {
    for (const [tz, start] of [['CET','2026-07-01T22:00:00.000Z'],['MET','2026-07-01T22:00:00.000Z'],['EET','2026-07-01T21:00:00.000Z'],['WET','2026-07-01T23:00:00.000Z']]) {
      const result = await summaryAt('2026-07-02T12:00:00.000Z', `?tz=${tz}`);
      expect(result.periodStart).toBe(start); expect(result.timeZone).toBe(tz);
    }
  });
  test('summary supports new IANA zones independently of the Postgres zone catalog', async () => {
    const result = await summaryAt('2026-07-02T12:00:00.000Z', '?tz=America/Coyhaique');
    expect(result.periodStart).toBe('2026-07-02T03:00:00.000Z'); expect(result.timeZone).toBe('America/Coyhaique');
  });
  test('summary today includes both occurrences of a repeated midnight', async () => {
    // Havana falls back at 01:00 to 00:00: the day begins at the first midnight.
    await owner`INSERT INTO drives(id,car_id,start_date,end_date,distance,duration_min) VALUES
      (100,2,'2026-11-01 04:30:00','2026-11-01 04:31:00',10,1),
      (101,2,'2026-11-01 05:30:00','2026-11-01 05:31:00',20,1)`;
    const result = await summaryAt('2026-11-01T12:00:00.000Z', '?tz=America/Havana');
    expect(result.periodStart).toBe('2026-11-01T04:00:00.000Z'); expect(result.driveCount).toBe(2); expect(result.distanceKm).toBe(30);
  });
  test('vehicles expose only VIN suffix and installed firmware', async () => {
    const cars = await json('/v1/vehicles'); expect(cars).toHaveLength(3);
    expect(cars[0]).toEqual({ id:1, name:'Synthetic Model 3', model:'3', trim:'LR', exteriorColor:'White', vinSuffix:'000001', firmware:'2026.2', hasData:true });
  });
  test('a configured vehicle hides every other car as not found', async () => {
    const only = createApp(auth, new Telemetry(reader, 'USD', undefined, false, () => {}, 3), () => {}, null, null, new ServiceLog(authDb), null, new SpeedEfficiencyHistory(reader));
    const get = (path: string) => only.request(path, { headers: { Authorization: `Bearer ${token}` } });
    expect((await (await get('/v1/vehicles')).json() as any).map((c: any) => c.id)).toEqual([3]);
    expect((await get('/v1/vehicles/3/status')).status).toBe(200);
    expect((await get('/v1/vehicles/3/records')).status).toBe(200);
    expect((await get('/v1/vehicles/3/speed-efficiency')).status).toBe(200);
    expect((await get('/v1/charges/2')).status).toBe(200);
    const hidden = ['/v1/vehicles/1/status','/v1/vehicles/1/summary','/v1/vehicles/1/timeline','/v1/vehicles/1/drives','/v1/vehicles/1/charges',
      '/v1/vehicles/1/idles','/v1/vehicles/1/battery','/v1/vehicles/1/mileage','/v1/vehicles/1/records','/v1/vehicles/1/speed-efficiency','/v1/vehicles/1/firmware','/v1/vehicles/1/places','/v1/vehicles/1/service',
      '/v1/vehicles/1/charger-locations','/v1/vehicles/1/commands','/v1/vehicles/1/tesla-charging-sessions','/v1/drives/1','/v1/charges/1',
      `/v1/drives/${telemetryDriveId(1, new Date())}`,`/v1/charges/${telemetryDriveId(1, new Date())}`];
    for (const path of hidden) {
      const r = await get(path); expect([path, r.status]).toEqual([path, 404]); expect((await r.json() as any).error.code).toBe('not_found');
    }
    expect((await only.request('/v1/vehicles/1/service', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Wipers', intervalMonths: 12 }) })).status).toBe(404);
    // Unset, every car stays visible.
    expect(await json('/v1/vehicles')).toHaveLength(3);
  });
  test('hasData marks vehicles without any SOC observation, matching status 409', async () => {
    const byId = async () => Object.fromEntries((await json('/v1/vehicles')).map((c:any) => [c.id, c.hasData]));
    expect(await byId()).toEqual({ 1:true, 2:false, 3:true });
    expect((await request('/v1/vehicles/2/status')).status).toBe(409);
    // Neither a position without SOC nor a stale streamed (unpolled) sample is a status observation.
    await owner`INSERT INTO positions (id, car_id, date, latitude, longitude, battery_level) VALUES
      (900, 2, now() AT TIME ZONE 'UTC', 40, -74, NULL), (901, 2, now() AT TIME ZONE 'UTC' - interval '2 days', 40, -74, 60)`;
    expect((await byId())[2]).toBe(false); expect((await request('/v1/vehicles/2/status')).status).toBe(409);
    // An open charging session's sample alone counts and makes status available.
    await owner`INSERT INTO charging_processes (id, car_id, position_id, start_date) VALUES (900, 2, 900, now() AT TIME ZONE 'UTC')`;
    await owner`INSERT INTO charges (id, charging_process_id, date, battery_level, charge_energy_added, charger_power, ideal_battery_range_km) VALUES (900, 900, now() AT TIME ZONE 'UTC', 55, 1, 11, 200)`;
    expect((await byId())[2]).toBe(true); expect((await json('/v1/vehicles/2/status')).batteryLevel).toBe(55);
  });
  test('hasData agrees with status when the reading status picks has no SOC', async () => {
    const agree = async () => {
      const cars = await json('/v1/vehicles');
      for (const car of cars) expect([car.id, car.hasData]).toEqual([car.id, (await request(`/v1/vehicles/${car.id}/status`)).status === 200]);
      return Object.fromEntries(cars.map((c:any) => [c.id, c.hasData]));
    };
    expect(await agree()).toEqual({ 1:true, 2:false, 3:true });
    // An old poll with SOC, then a position without SOC within 15 minutes: status reads the later one.
    await owner`INSERT INTO positions (id, car_id, date, latitude, longitude, battery_level, ideal_battery_range_km, rated_battery_range_km) VALUES
      (910, 2, now() AT TIME ZONE 'UTC' - interval '3 days', 40, -74, 60, 300, 300),
      (911, 2, now() AT TIME ZONE 'UTC' - interval '3 days' + interval '5 minutes', 40, -74, NULL, NULL, NULL)`;
    expect((await agree())[2]).toBe(false);
    // An open charge whose newest sample has no SOC, although an earlier one did.
    await owner`INSERT INTO charging_processes (id, car_id, position_id, start_date) VALUES (910, 2, 911, now() AT TIME ZONE 'UTC' - interval '1 hour')`;
    await owner`INSERT INTO charges (id, charging_process_id, date, battery_level, charge_energy_added, charger_power, ideal_battery_range_km) VALUES
      (910, 910, now() AT TIME ZONE 'UTC' - interval '50 minutes', 55, 1, 11, 200), (911, 910, now() AT TIME ZONE 'UTC' - interval '40 minutes', NULL, 2, 11, 210)`;
    expect((await agree())[2]).toBe(false);
    await owner`INSERT INTO charges (id, charging_process_id, date, battery_level, charge_energy_added, charger_power, ideal_battery_range_km) VALUES
      (912, 910, now() AT TIME ZONE 'UTC' - interval '30 minutes', 57, 3, 11, 220)`;
    expect((await agree())[2]).toBe(true);
  });
  test('status maps observations and unknown live attributes without fabricating zeros', async () => {
    const status = await json('/v1/vehicles/1/status'); expect(status.state).toBe('asleep'); expect(status.batteryLevel).toBe(84);
    expect(status.ratedRangeKm).toBe(420); expect(status.insideTempC).toBe(21); expect(status.location.latitude).toBe(40.01);
    // No charge at the parked position: the drive that ended there names it.
    expect(status.location.address).toBe('2 Synthetic Street');
    for (const key of ['locked','sentryMode','chargeLimit','minutesToFull','chargingState']) expect(status[key]).toBeNull();
    const r = await request('/v1/vehicles/2/status'); expect(r.status).toBe(409); expect((await r.json() as any).error.code).toBe('data_unavailable');
  });
  test('location age stays tied to its position when other status becomes fresh', async () => {
    const before = await json('/v1/vehicles/1/status');
    expect(before.locationUpdatedAt).toBeString();
    await owner`INSERT INTO updates (id, car_id, start_date) VALUES (500, 1, now() AT TIME ZONE 'UTC')`;
    const after = await json('/v1/vehicles/1/status');
    expect(after.locationUpdatedAt).toBe(before.locationUpdatedAt);
    expect(new Date(after.updatedAt).getTime()).toBeGreaterThan(new Date(after.locationUpdatedAt).getTime());
  });
  test('active drive, charge sample and update take precedence over logged state', async () => {
    await owner`UPDATE drives SET end_date = NULL WHERE id = 3`;
    expect((await json('/v1/vehicles/1/status')).state).toBe('driving');
    await owner`UPDATE drives SET end_date = (now() AT TIME ZONE 'UTC')::date - interval '1 day' + interval '9 hours' WHERE id = 3`;
    await owner`UPDATE charging_processes SET end_date = NULL WHERE id = 1`;
    await owner`UPDATE charges SET date = now() AT TIME ZONE 'UTC' WHERE id = 2`;
    const status = await json('/v1/vehicles/1/status'); expect(status.state).toBe('charging'); expect(status.batteryLevel).toBe(93);
    await owner`INSERT INTO updates (id, car_id, start_date) VALUES (3,1, now() AT TIME ZONE 'UTC')`;
    expect((await json('/v1/vehicles/1/status')).state).toBe('updating');
  });
  test('drive detail is flat, with ordered samples and rated-energy estimate', async () => {
    const d = await json('/v1/drives/1'); expect(d.distanceKm).toBe(40); expect(d.durationMin).toBe(60);
    expect(d.energyUsedKwh).toBeCloseTo(6); expect(d.efficiencyWhPerKm).toBeCloseTo(150);
    expect(d.startBatteryLevel).toBe(80); expect(d.endBatteryLevel).toBe(72); expect(d.maxSpeedKph).toBe(100); expect(d.elevationGainM).toBe(120);
    expect(d.path.map((p: any) => p.elevationM)).toEqual([10,80,20]); expect(d.summary).toBeUndefined();
  });
  test('charge detail is flat with energy, costs, samples, and efficiency ratio', async () => {
    const ch = await json('/v1/charges/1'); expect(ch.energyAddedKwh).toBe(21); expect(ch.energyUsedKwh).toBe(24); expect(ch.cost).toBe(4.8);
    expect(ch.currency).toBe('USD'); expect(ch.maxPowerKw).toBe(11); expect(ch.fastCharger).toBe(false); expect(ch.efficiency).toBeCloseTo(0.875);
    expect(ch.samples).toHaveLength(2); expect(ch.samples[0].powerKw).toBe(11); expect(ch.samples[0].ratedRangeKm).toBe(325);
    expect(ch.source).toBe('teslamate'); expect(ch.avgPowerKw).toBe(11); expect(ch.energyFromGridKwh).toBeNull(); expect(ch.street).toBeNull(); expect(ch.city).toBeNull();
    expect(ch.fastChargerBrand).toBeNull();
  });
  test('charge network brand comes from DC charger reports only', async () => {
    expect((await json('/v1/charges/2')).fastChargerBrand).toBeNull();
    await owner`UPDATE charges SET fast_charger_brand = 'Tesla' WHERE id = 3`;
    await owner`UPDATE charges SET fast_charger_brand = 'Other' WHERE id = 1`;
    expect((await json('/v1/charges/2')).fastChargerBrand).toBe('Tesla');
    expect((await json('/v1/charges/1')).fastChargerBrand).toBeNull();
    expect((await json('/v1/vehicles/3/charges')).items[0].fastChargerBrand).toBe('Tesla');
  });
  test('cursor pagination is deterministic for equal timestamps and scoped to filters', async () => {
    const seen: number[] = []; let cursor: string | null = null;
    do { const result = await json('/v1/vehicles/1/drives?limit=1' + (cursor ? `&cursor=${cursor}` : '')); seen.push(result.items[0].id); cursor = result.nextCursor; } while (cursor);
    expect(seen).toEqual([4,3,2,1]);
    const p = await json('/v1/vehicles/1/drives?limit=1');
    expect((await request(`/v1/vehicles/1/charges?cursor=${p.nextCursor}`)).status).toBe(400);
    expect((await request(`/v1/vehicles/1/drives?from=2026-01-01T00:00:00Z&cursor=${p.nextCursor}`)).status).toBe(400);
    const ch = await json('/v1/vehicles/1/charges?limit=1'); expect(ch.nextCursor).toBeNull();
  });
  test('cursors retain microsecond ordering without duplicates or skipped records', async () => {
    await owner`UPDATE drives SET start_date = (now() AT TIME ZONE 'UTC')::date - interval '1 day' + interval '8 hours 0.000999 seconds' WHERE id = 3`;
    await owner`UPDATE drives SET start_date = (now() AT TIME ZONE 'UTC')::date - interval '1 day' + interval '8 hours 0.000111 seconds' WHERE id = 4`;
    const first = await json('/v1/vehicles/1/drives?limit=1'); expect(first.items[0].id).toBe(3);
    expect(first.items[0]._cursorStart).toBeUndefined();
    const second = await json(`/v1/vehicles/1/drives?limit=1&cursor=${first.nextCursor}`); expect(second.items[0].id).toBe(4);
    const third = await json(`/v1/vehicles/1/drives?limit=1&cursor=${second.nextCursor}`); expect(third.items[0].id).toBe(2);
    const d = await json('/v1/drives/1'); expect(d._cursorStart).toBeUndefined();
  });
  test('unsampled drives do not poison history or aggregates; detail reports unavailable', async () => {
    await owner`INSERT INTO drives (id,car_id,start_date) VALUES(20,1,now() AT TIME ZONE 'UTC')`;
    expect((await request('/v1/drives/20')).status).toBe(409);
    expect((await json('/v1/vehicles/1/drives')).items.map((r:any)=>r.id)).toEqual([4,3,2,1]);
    expect((await json('/v1/vehicles/1/summary?range=7d')).distanceKm).toBe(105);
    expect((await json('/v1/vehicles/1/mileage'))[0].distanceKm).toBeGreaterThan(0);
  });
  test('TeslaMate-shaped open drives derive first and last measurements before close_drive', async () => {
    await owner`INSERT INTO drives(id,car_id,start_date) VALUES(20,1,now() AT TIME ZONE 'UTC'-interval '10 minutes')`;
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,odometer,battery_level,rated_battery_range_km,ideal_battery_range_km) VALUES
      (20,1,20,now() AT TIME ZONE 'UTC'-interval '10 minutes',40,-74,10100,80,400,400),
      (21,1,20,now() AT TIME ZONE 'UTC',40.01,-74.01,10110,78,390,390)`;
    const d = await json('/v1/drives/20'); expect(d.end).toBeNull(); expect(d.distanceKm).toBe(10);
    expect(d.startBatteryLevel).toBe(80); expect(d.endBatteryLevel).toBe(78); expect(d.energyUsedKwh).toBeCloseTo(1.5);
    expect((await json('/v1/vehicles/1/status')).state).toBe('driving');
    expect((await json('/v1/vehicles/1/drives')).items[0].id).toBe(20);
    // The ten-minute fixture may cross UTC midnight; verify its contribution
    // alongside the 105 km seeded history without assuming a calendar bucket.
    expect((await json('/v1/vehicles/1/summary?range=7d')).distanceKm).toBe(115);
    expect((await json('/v1/vehicles/1/mileage?bucket=day')).reduce((sum:number, row:any) => sum + row.distanceKm, 0)).toBe(115);
  });
  test('mixed streamed/polled positions keep range energy and status fields stable', async () => {
    await owner`INSERT INTO drives(id,car_id,start_date) VALUES(20,1,now() AT TIME ZONE 'UTC'-interval '10 minutes')`;
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,odometer,battery_level) VALUES
      (20,1,20,now() AT TIME ZONE 'UTC'-interval '10 minutes 2 seconds',40,-74,10100,80),
      (23,1,20,now() AT TIME ZONE 'UTC',40.02,-74.02,10110,77)`;
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,odometer,battery_level,usable_battery_level,ideal_battery_range_km,rated_battery_range_km,est_battery_range_km,inside_temp,outside_temp,is_climate_on,driver_temp_setting) VALUES
      (21,1,20,now() AT TIME ZONE 'UTC'-interval '9 minutes',40,-74,10101,80,80,400,400,380,21,10,false,21),
      (22,1,20,now() AT TIME ZONE 'UTC'-interval '1 minute',40.01,-74.01,10109,78,78,390,390,370,22,11,true,22)`;
    const drive = await json('/v1/drives/20'); expect(drive.energyUsedKwh).toBeCloseTo(1.5); expect(drive.efficiencyWhPerKm).toBeCloseTo(150);
    const status = await json('/v1/vehicles/1/status'); expect(status.batteryLevel).toBe(77); expect(status.odometerKm).toBe(10110);
    expect(status.ratedRangeKm).toBe(390); expect(status.usableBatteryLevel).toBe(78); expect(status.insideTempC).toBe(22); expect(status.climateOn).toBe(true);
    expect(status.location.latitude).toBe(40.02);
    // Preserve the 1.5 kWh open-drive contribution even at day/month boundaries.
    expect((await json('/v1/vehicles/1/summary?range=7d')).energyUsedKwh).toBeCloseTo(17.25);
    for (const bucket of ['day', 'month']) {
      expect((await json(`/v1/vehicles/1/mileage?bucket=${bucket}`)).reduce((sum:number, row:any) => sum + row.energyUsedKwh, 0)).toBeCloseTo(17.25);
    }
    const idle = (await json('/v1/vehicles/1/idles')).items.find((r:any)=>r.id===6); expect(idle.endBatteryLevel).toBe(80);
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,odometer,battery_level) VALUES(24,1,20,now() AT TIME ZONE 'UTC',40.03,-74.03,10111,76)`;
    expect((await json('/v1/drives/20')).energyUsedKwh).toBeCloseTo(1.5);
    expect((await json('/v1/vehicles/1/status')).ratedRangeKm).toBe(390);
    const [last] = await owner`SELECT date FROM positions WHERE id=24`;
    expect(Date.parse((await json('/v1/health')).teslamate.lastDataAt)).toBeGreaterThanOrEqual(+last!.date);
  });
  test('battery degradation uses capacity estimates and rejects zero usable SOC', async () => {
    await owner`UPDATE charges SET rated_battery_range_km = 418.5 WHERE id = 2`;
    const b = await json('/v1/vehicles/1/battery'); expect(b.capacityNewKwh).toBeCloseTo(67.5); expect(b.capacityNowKwh).toBeCloseTo(71.25);
    // Earliest known maximum final sample is the baseline; zero SOC must not divide by zero.
    await owner`UPDATE charges SET usable_battery_level = 0 WHERE charging_process_id = 1`;
    const empty = await json('/v1/vehicles/1/battery'); expect(empty.capacityNewKwh).toBeNull(); expect(empty.capacityNowKwh).toBeNull();
  });
  test('from is inclusive and to exclusive', async () => {
    const d = await json('/v1/drives/1'); const p = await json(`/v1/vehicles/1/drives?from=${d.start}&to=${d.end}`); expect(p.items.map((r:any) => r.id)).toEqual([1]);
  });
  test('idles merge overlapping drives, derive observed loss and state overlap', async () => {
    const p = await json('/v1/vehicles/1/idles'); expect(p.items).toHaveLength(4);
    const idle = p.items.find((r:any) => r.id === 2); expect(idle.durationMin).toBe(120); expect(idle.startBatteryLevel).toBe(72); expect(idle.endBatteryLevel).toBe(70);
    expect(idle.rangeLostKm).toBe(10); expect(idle.energyLostKwh).toBeCloseTo(1.5); expect(idle.asleepMinutes).toBe(60); expect(p.items.find((r:any) => r.id===4).asleepMinutes).toBe(0); expect(idle.climateMinutes).toBe(5); expect(idle.sentryMinutes).toBeNull(); expect(p.items.find((r:any)=>r.id===4).climateMinutes).toBe(0);
    const exact = await json('/v1/vehicles/1/idles?minMinutes=120'); expect(exact.items.some((r:any) => r.id===2)).toBe(false);
    const first = await json('/v1/vehicles/1/idles?limit=1'); const next = await json(`/v1/vehicles/1/idles?limit=1&cursor=${first.nextCursor}`); expect(next.items[0].id).not.toBe(first.items[0].id);
  });
  test('idles name the town and street, and the parked session runs live to now', async () => {
    await owner`UPDATE addresses SET city='Synthetic City', road='Synthetic Street', house_number='2' WHERE id=2`;
    const first = await json('/v1/vehicles/1/idles');
    const live = first.items[0];
    // Status timestamps newer than parking cannot vouch for readings measured before it.
    expect(live).toMatchObject({id:6,end:null,city:'Synthetic City',street:'2 Synthetic Street',startBatteryLevel:84,endBatteryLevel:null,rangeLostKm:null,energyLostKwh:null});
    expect(live.durationMin).toBeGreaterThan(14*60);
    for (const key of ['_finish','_kwhPerKm','_startRange']) expect(live[key]).toBeUndefined();
    expect(first.items.find((r:any)=>r.id===2)).toMatchObject({city:'Synthetic City',street:'2 Synthetic Street'});
    // A reading at the very instant it parked is not after it.
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude,battery_level,usable_battery_level,rated_battery_range_km,ideal_battery_range_km)
      VALUES(28,1,${live.start}::timestamp,40.01,-74.01,70,70,350,350)`;
    expect((await json('/v1/vehicles/1/idles')).items[0]).toMatchObject({id:6,endBatteryLevel:null,rangeLostKm:null});
    // Battery and range must each be measured after parking.
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude,battery_level,usable_battery_level)
      VALUES(29,1,now() AT TIME ZONE 'UTC' - interval '2 minutes',40.01,-74.01,82,82)`;
    expect((await json('/v1/vehicles/1/idles')).items[0]).toMatchObject({id:6,endBatteryLevel:82,rangeLostKm:null,energyLostKwh:null});
    // A later poll while parked is the live end reading.
    await owner`INSERT INTO positions(id,car_id,date,latitude,longitude,battery_level,usable_battery_level,rated_battery_range_km,ideal_battery_range_km)
      VALUES(30,1,now() AT TIME ZONE 'UTC' - interval '1 minute',40.01,-74.01,80,80,400,400)`;
    expect((await json('/v1/vehicles/1/idles')).items[0]).toMatchObject({id:6,endBatteryLevel:80,rangeLostKm:20});
    expect((await json('/v1/vehicles/1/idles')).items[0].energyLostKwh).toBeCloseTo(3);
    // Live readings never feed the average drain.
    const battery = await json('/v1/vehicles/1/battery'); expect(battery.avgIdleDrainPctPerDay).toBeGreaterThan(0);
    // Driving again ends the parked session.
    await owner`UPDATE drives SET end_date=NULL WHERE id=3`;
    expect((await json('/v1/vehicles/1/idles')).items.some((r:any)=>r.end==null)).toBe(false);
  });
  test('partial logger-state coverage cannot fabricate a complete asleep total', async () => {
    await owner`DELETE FROM states WHERE id IN (3,4)`;
    const idle = (await json('/v1/vehicles/1/idles')).items.find((r:any) => r.id===2);
    expect(idle.asleepMinutes).toBeNull();
  });
  test('idle range uses stored or bounded polled range when the next drive starts streamed', async () => {
    await owner`UPDATE positions SET rated_battery_range_km=NULL, ideal_battery_range_km=NULL WHERE id=4`;
    const idle = async () => (await json('/v1/vehicles/1/idles')).items.find((r:any)=>r.id===2);
    expect((await idle()).rangeLostKm).toBe(10); // Closed drive's stored start range.
    await owner`UPDATE drives SET start_rated_range_km=NULL WHERE id=2`;
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,odometer,ideal_battery_range_km,rated_battery_range_km)
      SELECT 20,1,2,start_date+interval '1 minute',40,-74,10041,349,349 FROM drives WHERE id=2`;
    expect((await idle()).rangeLostKm).toBe(11);
    expect((await idle()).energyLostKwh).toBeCloseTo(1.65);
    await owner`UPDATE drives SET start_position_id=NULL,end_position_id=NULL,end_date=NULL WHERE id=2`;
    expect((await idle()).endBatteryLevel).toBe(70); // Open drive retains first streamed battery.
    expect((await idle()).rangeLostKm).toBe(11);
    await owner`UPDATE positions SET date=date+interval '20 minutes' WHERE id=20`;
    expect((await idle()).rangeLostKm).toBeNull(); // A distant poll cannot fill the boundary.
    expect((await idle()).energyLostKwh).toBeNull();
  });
  test('idle missing boundary readings stay null', async () => {
    await owner`UPDATE drives SET start_rated_range_km=NULL WHERE id=2`;
    await owner`UPDATE positions SET rated_battery_range_km = NULL, battery_level = NULL WHERE id = 4`;
    const idle = (await json('/v1/vehicles/1/idles')).items.find((r:any) => r.id===2); expect(idle.rangeLostKm).toBeNull(); expect(idle.energyLostKwh).toBeNull(); expect(idle.endBatteryLevel).toBeNull();
  });
  test('battery health follows rated range and usable SOC with modal efficiency', async () => {
    const b = await json('/v1/vehicles/1/battery'); expect(b.capacityNewKwh).toBeCloseTo(75); expect(b.capacityNowKwh).toBeCloseTo(75);
    expect(b.healthPercent).toBeCloseTo(100); expect(b.ratedRangeAt100Km).toBeCloseTo(500); expect(b.history[0].ratedRangeAt100Km).toBeCloseTo(500); expect(b.avgIdleDrainPctPerDay).toBeGreaterThan(0);
    const derived = await json('/v1/vehicles/3/battery'); expect(derived.capacityNowKwh).toBeCloseTo(75); // 20 / 100 km = 0.2 kWh/km, 300 / 80% = 375km.
    const empty = await json('/v1/vehicles/2/battery'); expect(empty.history).toEqual([]); expect(empty.capacityNewKwh).toBeNull(); expect(empty.healthPercent).toBeNull();
  });
  test('summary, mileage buckets, firmware and geofence billing map correctly', async () => {
    const summary = await json('/v1/vehicles/1/summary?range=7d'); expect(summary.distanceKm).toBe(105); expect(summary.driveCount).toBe(4); expect(summary.chargeCount).toBe(1); expect(summary.energyUsedKwh).toBeCloseTo(15.75); expect(summary.energyAddedKwh).toBe(21);
    for (const bucket of ['day','week','month']) { const buckets = await json(`/v1/vehicles/1/mileage?bucket=${bucket}`); expect(buckets.reduce((sum:number,r:any) => sum+r.distanceKm,0)).toBe(105); }
    const firmware = await json('/v1/vehicles/1/firmware'); expect(firmware[0].previousVersion).toBe('2026.1'); expect(firmware[1].previousVersion).toBeNull();
    const places = await json('/v1/vehicles/1/places'); expect(places.find((r:any) => r.id===1).costPerKwh).toBe(0.2); expect(places.find((r:any) => r.id===2).costPerKwh).toBeNull();
  });
  test('records name the best finished drives, days and charges from TeslaMate history', async () => {
    const day = (offset: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - offset)).toISOString().slice(0, 10);
    const r = await json('/v1/vehicles/1/records');
    expect(r.vehicleId).toBe(1); expect(r.timeZone).toBe('UTC'); expect(r.driveCount).toBe(4); expect(r.chargeCount).toBe(1);
    // Every fixture drive is 150 Wh/km and three run 60 minutes: ties go to the earliest, drive 1.
    expect(r.drives.longestKm).toMatchObject({ id: 1, value: 40 }); expect(r.drives.longestMin).toMatchObject({ id: 1, value: 60 });
    expect(r.drives.mostEfficientWhPerKm.id).toBe(1); expect(r.drives.mostEfficientWhPerKm.value).toBeCloseTo(150); expect(r.drives.efficiencyDrives).toBe(4);
    expect(r.days.mostDistanceKm).toEqual({ day: day(2), value: 60, driveCount: 2 });
    expect(r.days.longestStreak).toEqual({ days: 2, firstDay: day(2), lastDay: day(1) });
    expect(r.charges.mostEnergyKwh).toMatchObject({ id: 1, value: 21 }); expect(r.charges.highestPowerKw).toMatchObject({ id: 1, value: 11 });
    expect(r.firstDriveAt).toBe((await json('/v1/drives/1')).start);
    // An open drive or session is still growing and holds no record.
    await owner`INSERT INTO drives(id,car_id,start_date,distance,duration_min) VALUES(20,1,now() AT TIME ZONE 'UTC'-interval '10 minutes',900,10)`;
    await owner`INSERT INTO charging_processes(id,car_id,position_id,start_date,charge_energy_added) VALUES(20,1,6,now() AT TIME ZONE 'UTC'-interval '5 minutes',90)`;
    const open = await json('/v1/vehicles/1/records'); expect(open.drives.longestKm.id).toBe(1); expect(open.charges.mostEnergyKwh.id).toBe(1); expect(open.driveCount).toBe(4);
    // Unmeasured energy drops a drive from the efficiency record without inventing a zero.
    await owner`UPDATE drives SET end_rated_range_km = NULL WHERE id = 1`; await owner`UPDATE positions SET rated_battery_range_km = NULL WHERE id = 3`;
    const partial = await json('/v1/vehicles/1/records'); expect(partial.drives.mostEfficientWhPerKm.id).toBe(2); expect(partial.drives.efficiencyDrives).toBe(3);
    // A car with no history has null records; another car's sessions never leak in.
    const empty = await json('/v1/vehicles/2/records'); expect(empty.drives.longestKm).toBeNull(); expect(empty.days.longestStreak).toBeNull(); expect(empty.charges.mostEnergyKwh).toBeNull();
    expect((await json('/v1/vehicles/3/records')).charges.mostEnergyKwh).toMatchObject({ id: 2, value: 20 });
    // The zone moves the calendar days; a bad zone or unknown car is rejected.
    // At UTC+14 drive 2 (11:00 UTC) moves onto the next local day with drives 3 and 4: 20+30+15 km.
    expect((await json('/v1/vehicles/1/records?tz=Pacific/Kiritimati')).days.mostDistanceKm).toEqual({ day: day(1), value: 65, driveCount: 3 });
    expect((await request('/v1/vehicles/1/records?tz=%2B05:00')).status).toBe(400);
    expect((await request('/v1/vehicles/99/records')).status).toBe(404);
  });
  test('speed efficiency bands recorded drive intervals by speed without bridging gaps', async () => {
    // Synthetic drive 30, one day ago: 60 samples 10 s apart at 60 km/h and 12 kW (590 s, 9.83 km, 1.97 kWh),
    // then a 200 s recording gap, two slow samples, a sample without power, and two at 170 km/h.
    const base = `(now() AT TIME ZONE 'UTC') - interval '1 day'`;
    await owner`INSERT INTO drives(id,car_id,start_date,end_date,distance,duration_min) VALUES(30,1,(now() AT TIME ZONE 'UTC')-interval '1 day',(now() AT TIME ZONE 'UTC')-interval '1 day'+interval '20 minutes',12,20)`;
    await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power)
      SELECT 1000+n,1,30,${base}+n*interval '10 seconds',37.77,-122.42,60,12 FROM generate_series(0,59) n`);
    await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power) VALUES
      (1100,1,30,${base}+interval '790 seconds',37.77,-122.42,6,3), (1101,1,30,${base}+interval '800 seconds',37.77,-122.42,4,3),
      (1102,1,30,${base}+interval '810 seconds',37.77,-122.42,80,NULL), (1103,1,30,${base}+interval '820 seconds',37.77,-122.42,80,20),
      (1104,1,30,${base}+interval '830 seconds',37.77,-122.42,170,60), (1105,1,30,${base}+interval '840 seconds',37.77,-122.42,170,60)`);
    // Another car's drive at the same speed must not leak in.
    await owner`INSERT INTO drives(id,car_id,start_date,end_date) VALUES(31,3,(now() AT TIME ZONE 'UTC')-interval '1 day',(now() AT TIME ZONE 'UTC')-interval '1 day'+interval '5 minutes')`;
    await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power)
      SELECT 1200+n,3,31,${base}+n*interval '10 seconds',37.77,-122.42,60,40 FROM generate_series(0,29) n`);
    const r = await json('/v1/vehicles/1/speed-efficiency');
    expect(r).toMatchObject({ vehicleId: 1, source: 'teslamate', bandKph: 10, minSpeedKph: 10, maxGapSeconds: 120, minBandKm: 1 });
    expect(+new Date(r.to) - +new Date(r.from)).toBe(365 * 86_400_000);
    // The fixture drives' samples are 30 minutes apart: gaps, so they add nothing.
    expect(r.bands.map((b: any) => [b.minKph, b.maxKph])).toEqual([[60, 70], [120, 130], [160, null]]);
    const [cruise, mixed, fast] = r.bands;
    expect(cruise.intervals).toBe(59); expect(cruise.drives).toBe(1); expect(cruise.minutes).toBeCloseTo(590 / 60);
    expect(cruise.distanceKm).toBeCloseTo(60 * 590 / 3600); expect(cruise.energyKwh).toBeCloseTo(12 * 590 / 3600); expect(cruise.whPerKm).toBeCloseTo(200);
    // The missing power reading breaks both of its intervals; 80->170 km/h is one interval at a mean 125 km/h and 40 kW.
    expect(mixed).toMatchObject({ intervals: 1, whPerKm: null }); expect(mixed.distanceKm).toBeCloseTo(125 * 10 / 3600); expect(mixed.energyKwh).toBeCloseTo(40 * 10 / 3600);
    // Under a kilometre: distance and energy are reported, Wh/km is not stated.
    expect(fast).toMatchObject({ intervals: 1, whPerKm: null }); expect(fast.distanceKm).toBeCloseTo(170 * 10 / 3600);
    expect(r.coverage.intervals).toBe(61); expect(r.coverage.drives).toBe(1);
    expect(r.coverage.belowMinSpeedKm).toBeCloseTo(5 * 10 / 3600);
    expect(r.coverage.distanceKm).toBeCloseTo((60 * 590 + 125 * 10 + 170 * 10) / 3600);
    expect(r.coverage.whPerKm).toBeCloseTo((12 * 590 + 40 * 10 + 60 * 10) * 1000 / (60 * 590 + 125 * 10 + 170 * 10));
    // A faulty smallint power reading (-32768) between valid samples breaks both of its intervals instead of failing the request.
    await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power) VALUES
      (1110,1,30,${base}+interval '1100 seconds',37.77,-122.42,100,30), (1111,1,30,${base}+interval '1110 seconds',37.77,-122.42,100,-32768),
      (1112,1,30,${base}+interval '1120 seconds',37.77,-122.42,100,30), (1113,1,30,${base}+interval '1130 seconds',37.77,-122.42,100,30),
      (1114,1,30,${base}+interval '1140 seconds',37.77,-122.42,400,30), (1115,1,30,${base}+interval '1150 seconds',37.77,-122.42,100,30)`);
    const faulty = await json('/v1/vehicles/1/speed-efficiency');
    // After a gap from 840 s, only 1120->1130 s survives: the -32768 kW and 400 km/h samples each break the intervals on both sides.
    expect(faulty.bands.find((b: any) => b.minKph === 100)).toMatchObject({ intervals: 1 }); expect(faulty.coverage.intervals).toBe(62);
    await owner`DELETE FROM positions WHERE id BETWEEN 1110 AND 1115`;
    // Rows sharing a drive and timestamp collapse when they agree; a contradiction voids that sample, whatever the insertion order.
    for (const [a, b] of [[90, 50], [50, 90]]) {
      await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power) VALUES
        (1120,1,30,${base}+interval '1300 seconds',37.77,-122.42,50,10), (1121,1,30,${base}+interval '1310 seconds',37.77,-122.42,${a},10),
        (1122,1,30,${base}+interval '1310 seconds',37.77,-122.42,${b},10), (1123,1,30,${base}+interval '1320 seconds',37.77,-122.42,50,10),
        (1124,1,30,${base}+interval '1500 seconds',37.77,-122.42,50,10), (1125,1,30,${base}+interval '1510 seconds',37.77,-122.42,50,10),
        (1126,1,30,${base}+interval '1510 seconds',37.77,-122.42,50,10), (1127,1,30,${base}+interval '1520 seconds',37.77,-122.42,50,10)`);
      const dupes = await json('/v1/vehicles/1/speed-efficiency');
      // Only the agreeing pair's two intervals (1500->1510->1520 s) count at 50 km/h.
      expect(dupes.bands.find((b: any) => b.minKph === 50)).toMatchObject({ intervals: 2 }); expect(dupes.coverage.intervals).toBe(63);
      await owner`DELETE FROM positions WHERE id BETWEEN 1120 AND 1127`;
    }
    // The bounds come back exactly as queried, to the microsecond: `to` is exclusive.
    const edge = `${new Date(Date.now() - 86_400_000 + 590_000).toISOString().slice(0, 19)}.000501Z`;
    await owner.unsafe(`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude,speed,power) VALUES
      (1130,3,31,'${edge.slice(0, 19)}.000500',37.77,-122.42,60,40), (1131,3,31,'${edge.slice(0, 19)}.000501',37.77,-122.42,60,40)`);
    const bounded = await json(`/v1/vehicles/3/speed-efficiency?to=${edge}`);
    expect(bounded.to).toBe(edge); expect(bounded.from.slice(19)).toBe('.000501Z');
    // The sample at .000501 is outside; one microsecond later it closes a 1 µs interval with the one at .000500.
    expect(bounded.coverage.intervals).toBe(29);
    expect((await json(`/v1/vehicles/3/speed-efficiency?to=${edge.slice(0, 19)}.000502Z`)).coverage.intervals).toBe(30);
    await owner`DELETE FROM positions WHERE id IN (1130,1131)`;
    // A window that ends before the drive, or an empty car, has no bands and states no efficiency.
    const before = await json(`/v1/vehicles/1/speed-efficiency?to=${new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 19)}Z`);
    expect(before.bands).toEqual([]); expect(before.coverage).toEqual({ drives: 0, distanceKm: 0, minutes: 0, intervals: 0, belowMinSpeedKm: 0, whPerKm: null });
    expect((await json('/v1/vehicles/2/speed-efficiency')).bands).toEqual([]);
    const other = (await json('/v1/vehicles/3/speed-efficiency')).bands; expect(other).toHaveLength(1);
    expect(other[0]).toMatchObject({ minKph: 60, intervals: 29 }); expect(other[0].whPerKm).toBeCloseTo(40 / 60 * 1000);
    for (const query of ['from=yesterday', 'from=0000-01-01T00:00:00Z', 'to=0001-01-01T00:00:00Z', 'from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z', `from=${new Date(Date.now() + 86_400_000).toISOString().slice(0, 19)}Z`])
      expect((await request(`/v1/vehicles/1/speed-efficiency?${query}`)).status).toBe(400);
    expect((await request('/v1/vehicles/99/speed-efficiency')).status).toBe(404);
    // Off by default: without SPEED_EFFICIENCY_ENABLED the server has no instance and answers 501.
    const disabled = createApp(auth, telemetry, () => {}), offGet = (path: string) => disabled.request(path, { headers: { Authorization: `Bearer ${token}` } });
    const off = await offGet('/v1/vehicles/1/speed-efficiency');
    expect(off.status).toBe(501); expect((await off.json() as any).error.code).toBe('speed_efficiency_unavailable');
    // Precedence, enabled or not: any bad window is 400 first, then an unknown car 404, then a disabled server 501.
    for (const query of ['from=yesterday', 'from=0000-01-01T00:00:00Z', 'to=0001-01-01T00:00:00Z', `from=${new Date(Date.now() + 86_400_000).toISOString().slice(0, 19)}Z`])
      for (const car of [1, 99]) expect([query, car, (await offGet(`/v1/vehicles/${car}/speed-efficiency?${query}`)).status]).toEqual([query, car, 400]);
    expect((await offGet('/v1/vehicles/99/speed-efficiency')).status).toBe(404);
  });
  test('unknown measurements cannot silently turn aggregate energy into a partial total', async () => {
    await owner`UPDATE drives SET end_rated_range_km = NULL WHERE id = 1`;
    await owner`UPDATE positions SET rated_battery_range_km = NULL WHERE id = 3`;
    // Drive 2 now uses 30 km of rated range over 20 km: efficiency must weight
    // only the measured drives' own distance (11.25 kWh over 65 km).
    await owner`UPDATE drives SET end_rated_range_km = 320 WHERE id = 2`;
    await owner`UPDATE charging_processes SET charge_energy_added = NULL, cost = NULL WHERE id = 1`;
    const summary = await json('/v1/vehicles/1/summary?range=7d');
    expect(summary.distanceKm).toBe(105); expect(summary.energyUsedKwh).toBeNull();
    // Efficiency is a ratio, so one unmeasured drive does not hide it.
    expect(summary.efficiencyWhPerKm).toBeCloseTo((30+30+15)*0.15*1000/65, 9);
    expect(summary.energyAddedKwh).toBeNull(); expect(summary.chargeCost).toBeNull();
    expect((await json('/v1/vehicles/1/mileage?bucket=month'))[0].energyUsedKwh).toBeNull();
  });
  test('no drive with measured energy leaves the summary efficiency unknown', async () => {
    await owner`UPDATE drives SET end_rated_range_km = NULL`;
    await owner`UPDATE positions SET rated_battery_range_km = NULL WHERE drive_id IS NOT NULL`;
    const summary = await json('/v1/vehicles/1/summary?range=7d');
    expect(summary.driveCount).toBe(4); expect(summary.energyUsedKwh).toBeNull(); expect(summary.efficiencyWhPerKm).toBeNull();
  });
  test('a Supercharger session above 181 kW does not overflow smallint power', async () => {
    await owner`INSERT INTO charging_processes (id, car_id, position_id, start_date, end_date, duration_min, charge_energy_added, start_battery_level, end_battery_level)
      VALUES (50, 1, 6, (now() AT TIME ZONE 'UTC') - interval '3 hours', (now() AT TIME ZONE 'UTC') - interval '2 hours 40 minutes', 20, 50, 20, 70)`;
    await owner`INSERT INTO charges (id, charging_process_id, date, battery_level, charge_energy_added, charger_power, ideal_battery_range_km, fast_charger_present)
      VALUES (50, 50, (now() AT TIME ZONE 'UTC') - interval '3 hours', 20, 0, 250, 100, true),
             (51, 50, (now() AT TIME ZONE 'UTC') - interval '2 hours 50 minutes', 45, 25, 250, 220, true),
             (52, 50, (now() AT TIME ZONE 'UTC') - interval '2 hours 40 minutes', 70, 50, 0, 340, true)`;
    const list = await json('/v1/vehicles/1/charges');
    const session = list.items.find((c: any) => c.id === 50);
    expect(session.maxPowerKw).toBe(250); expect(session.avgPowerKw).toBeCloseTo(250, 9);
    expect((await json('/v1/charges/50')).avgPowerKw).toBeCloseTo(250, 9);
  });
  test('timeline clips boundaries and prioritizes activities without overlaps', async () => {
    const timeline = await json('/v1/vehicles/1/timeline?hours=72'); expect(timeline.some((r:any) => r.kind==='drive')).toBe(true); expect(timeline.some((r:any) => r.kind==='asleep')).toBe(true);
    for (let i=0;i<timeline.length-1;i++) expect(Date.parse(timeline[i].start)).toBeGreaterThanOrEqual(Date.parse(timeline[i+1].end));
    expect(timeline.every((r:any) => Date.parse(r.end)>Date.parse(r.start))).toBe(true);
  });
  test('empty histories are empty, unknown resources are 404 and commands are 501', async () => {
    for (const kind of ['drives','charges','idles']) expect((await json(`/v1/vehicles/2/${kind}`)).items).toEqual([]);
    for (const path of ['/v1/vehicles/999/status','/v1/vehicles/999/drives','/v1/drives/999','/v1/charges/999']) expect((await request(path)).status).toBe(404);
    const r = await request('/v1/vehicles/1/commands/wake', {method:'POST',body:'{}'}); expect(r.status).toBe(501); expect((await r.json() as any).error.code).toBe('commands_unavailable');
  });
  test('invalid IDs, dates, ranges, limits and cursors receive 400', async () => {
    for (const path of ['/v1/vehicles/0/status','/v1/vehicles/1/drives?limit=101','/v1/vehicles/1/drives?limit=1.5','/v1/vehicles/1/drives?cursor=garbage','/v1/vehicles/1/drives?from=2026-02-30T00:00:00Z','/v1/vehicles/1/drives?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z','/v1/vehicles/1/summary?range=forever','/v1/vehicles/1/timeline?hours=745','/v1/vehicles/1/mileage?bucket=year','/v1/vehicles/1/idles?minMinutes=0']) expect((await request(path)).status).toBe(400);
  });
  test('history analytics stay within SQL timeout at realistic recording volume', async () => {
    await owner.begin(tx => tx.file(new URL('./scale.sql', import.meta.url)));
    // VACUUM must be a separate autocommit statement, not part of the SQL file.
    await owner`VACUUM (ANALYZE) public.positions`;
    const started = performance.now(), timings: Record<string, number> = {};
    const timed = async (name: string, path: string) => { const at = performance.now(); const value = await json(path); timings[name] = Math.round(performance.now()-at); return value; };
    const status = await timed('status','/v1/vehicles/1/status'); expect(status.vehicleId).toBe(1);
    const vehicles = await timed('vehicles','/v1/vehicles'); expect(vehicles.map((c:any)=>c.hasData)).toEqual([true,false,true]);
    const health = await timed('health','/v1/health'); expect(health.ok).toBe(true);
    const drives = await timed('drives', '/v1/vehicles/1/drives?limit=50'); expect(drives.items).toHaveLength(50);
    expect(drives.items.every((d:any)=>d.route.length<=64)).toBe(true);
    expect(drives.items.every((d:any)=>d.electricityRatePerKwh>0)).toBe(true);
    const mileage = await timed('mileage', '/v1/vehicles/1/mileage'); expect(mileage.length).toBeGreaterThan(1);
    // Before the coordinate-fallback step below clears end positions, so it compares with mileage.
    const records = await timed('records', '/v1/vehicles/1/records'); expect(records.driveCount).toBeGreaterThan(2500); expect(records.charges.mostEnergyKwh).not.toBeNull();
    const idles = await timed('idles', '/v1/vehicles/1/idles?limit=50'); expect(idles.items).toHaveLength(50);
    await owner`UPDATE drives SET end_position_id=NULL WHERE id>12450`;
    const fallbackIdles = await timed('idleCoordinatesFallback', '/v1/vehicles/1/idles?limit=50');
    expect(fallbackIdles.items).toHaveLength(50); expect(fallbackIdles.items.every((r:any)=>r.latitude===40 || r.latitude===40.01)).toBe(true);
    await timed('summaryZone','/v1/vehicles/1/summary?range=30d&tz=America/New_York');
    const battery = await timed('battery', '/v1/vehicles/1/battery'); expect(battery.capacityNowKwh).toBeGreaterThan(0);
    await timed('service','/v1/vehicles/1/service');
    // Each SQL statement also has the unchanged production 15-second timeout.
    console.log(JSON.stringify({ event:'scale_receipt', added:{drives:2500,positions:1722500,parkedPositions:222500,states:7500,chargingProcesses:1000,chargeSamples:100000}, milliseconds:timings }));
    expect(performance.now()-started).toBeLessThan(15000);
    // Speed efficiency reads every drive sample in its window: give the 1.5 million scale samples speed and power, then read all of them.
    await owner`UPDATE positions SET speed = 20 + (id % 100), power = 5 + (id % 30) WHERE drive_id > 10000`;
    await owner`VACUUM (ANALYZE) public.positions`;
    const speed = await timed('speedEfficiency', '/v1/vehicles/1/speed-efficiency?from=2019-01-01T00:00:00Z');
    expect(speed.coverage.drives).toBe(2500); expect(speed.coverage.intervals).toBe(2500 * 599); expect(speed.bands).toHaveLength(10);
    console.log(JSON.stringify({ event:'scale_receipt_speed_efficiency', milliseconds: timings.speedEfficiency }));
    expect(timings.speedEfficiency).toBeLessThan(15000);
  }, 120000);
  test('health failure is sanitized and no-data timestamp is null', async () => {
    await owner`TRUNCATE public.charges, public.positions, public.states CASCADE`;
    expect((await telemetry.health()).teslamate.lastDataAt).toBeNull();
    const broken = connect('postgres://nobody@127.0.0.1:1/no_db');
    try { expect(await new Telemetry(broken).health()).toEqual({ok:false,version:'0.1.0',teslamate:{reachable:false,lastDataAt:null}}); } finally { await broken.end(); }
  });
});

describe('database privilege boundaries', () => {
  const runAdmin = async (entry: string, prefix = '', suffix = '') => {
    const dir = await mkdtemp(join(tmpdir(),'volta-bootstrap-check-'));
    try {
      for (const name of ['bootstrap.sql','auth-recover.sql','auth-schema.sql','history-schema.sql','service-schema.sql','auth-grants.sql','privilege-checks.sql']) {
        const script = (await Bun.file(new URL(`../../deploy/${name}`,import.meta.url)).text()).split('\n').filter(line=>!line.startsWith('\\password ')).join('\n');
        await Bun.write(join(dir,name),script);
      }
      await Bun.write(join(dir,'run.sql'), `\\set ON_ERROR_STOP on\n${prefix}\n\\ir ${entry}\n${suffix}\n`);
      const psql = process.env.PG_BIN ? join(process.env.PG_BIN,'psql') : Bun.which('psql');
      if (!psql) throw new Error('PG_BIN or psql on PATH is required for the bootstrap test');
      const child = Bun.spawn([psql,url!,'-At','-v','ON_ERROR_STOP=1','-f',join(dir,'run.sql')],{stdout:'pipe',stderr:'pipe'});
      const [code,out,error] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
      return {code,out,error};
    } finally { await rm(dir,{recursive:true,force:true}); }
  };
  test('reader can select telemetry but cannot mutate it or read auth/private tokens', async () => {
    expect((await reader`SELECT count(*) FROM public.cars`).length).toBe(1);
    await expect(Promise.resolve(reader`UPDATE public.cars SET name = 'bad' WHERE id = 1`)).rejects.toBeDefined();
    await expect(Promise.resolve(reader`SELECT * FROM volta.devices`)).rejects.toBeDefined();
    await expect(Promise.resolve(reader`SELECT * FROM private.tokens`)).rejects.toBeDefined();
    // Even after explicitly disabling read-only, grants still prohibit mutations.
    const unrestricted = connect(process.env.TESLAMATE_DATABASE_URL!);
    try { await unrestricted`SET default_transaction_read_only = off`; await expect(Promise.resolve(unrestricted`UPDATE public.cars SET name = 'bad' WHERE id = 1`)).rejects.toBeDefined(); } finally { await unrestricted.end(); }
  });
  test('API connections turn JIT off, so cheap queries never pay LLVM compile time', async () => {
    const [row] = await reader`SELECT current_setting('jit') AS jit, current_setting('transaction_read_only') AS ro`;
    expect(row).toEqual({ jit: 'off', ro: 'on' });
  });
  test('bootstrap rejects unsafe legacy PUBLIC CREATE without changing shared grants', async () => {
    try {
      await owner`GRANT CREATE ON SCHEMA public TO PUBLIC`;
      const result = await runAdmin('bootstrap.sql');
      expect(result.code).not.toBe(0); expect(result.error).toContain('inherit unsafe privileges');
      const [row] = await owner`SELECT has_schema_privilege('volta_auth','public','CREATE') AS allowed`;
      expect(row!.allowed).toBe(true); // Bootstrap aborted instead of silently altering PUBLIC.
    } finally { await owner`REVOKE CREATE ON SCHEMA public FROM PUBLIC`; }
  });
  test('reapplied bootstrap preserves the ops telemetry limits', async () => {
    expect((await runAdmin('bootstrap.sql')).code).toBe(0);
    const [role] = await owner`SELECT rolconnlimit,rolconfig FROM pg_roles WHERE rolname='volta_reader'`;
    expect(role!.rolconnlimit).toBe(10);
    expect(role!.rolconfig).toEqual(expect.arrayContaining(['statement_timeout=30s','idle_in_transaction_session_timeout=60s','lock_timeout=5s','default_transaction_read_only=on']));
  });
  test('bootstrap and auth recovery reject inherited writes and sequence access in unrelated schemas', async () => {
    await owner`CREATE SCHEMA recovery_probe`;
    await owner`CREATE TABLE recovery_probe.data(id integer)`;
    await owner`CREATE SEQUENCE recovery_probe.counter`;
    await owner`GRANT USAGE ON SCHEMA recovery_probe TO PUBLIC`;
    try {
      for (const entry of ['bootstrap.sql','auth-recover.sql']) {
        await owner`GRANT UPDATE ON recovery_probe.data TO PUBLIC`;
        const writes = await runAdmin(entry); expect(writes.code).not.toBe(0); expect(writes.error).toContain('inherit unsafe privileges');
        await owner`REVOKE UPDATE ON recovery_probe.data FROM PUBLIC`;
        await owner`GRANT USAGE ON SEQUENCE recovery_probe.counter TO PUBLIC`;
        const sequence = await runAdmin(entry); expect(sequence.code).not.toBe(0); expect(sequence.error).toContain('inherit unsafe privileges');
        await owner`REVOKE USAGE ON SEQUENCE recovery_probe.counter FROM PUBLIC`;
        expect((await runAdmin(entry)).code).toBe(0);
      }
    } finally { await owner`DROP SCHEMA recovery_probe CASCADE`; }
  });
  test('same-cluster auth recovery restores grants without changing passwords or role settings', async () => {
    // The fixture gives both roles a synthetic password. Test files run in no
    // fixed order, so put the stored verifiers back for the files that follow.
    const before = await owner`SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('volta_reader','volta_auth')`;
    const restore = async () => {
      for (const role of before) {
        if (role.rolpassword !== null && !/^[A-Za-z0-9$:+/=-]+$/.test(role.rolpassword)) throw new Error('Unexpected password verifier format');
        await owner.unsafe(`ALTER ROLE ${role.rolname} PASSWORD ${role.rolpassword === null ? 'NULL' : `'${role.rolpassword}'`}`);
      }
    };
    try {
    const recovered = await runAdmin('auth-recover.sql', `
      -- Synthetic fixture password only; no real credential is read or logged.
      ALTER ROLE volta_reader PASSWORD 'synthetic-recovery-only';
      ALTER ROLE volta_auth PASSWORD 'synthetic-recovery-only';
      CREATE TEMP TABLE expected_roles AS SELECT a.rolname,a.rolpassword,r.rolconfig,r.rolconnlimit
        FROM pg_authid a JOIN pg_roles r USING(rolname)
        WHERE a.rolname IN ('volta_reader','volta_auth','volta_readonly');
      REVOKE USAGE ON SCHEMA volta FROM volta_auth;
      REVOKE ALL ON ALL TABLES IN SCHEMA volta FROM volta_auth;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA volta FROM volta_auth;`, `
      SELECT 'roles_preserved=' || bool_and(e.rolpassword IS NOT DISTINCT FROM r.rolpassword
        AND e.rolconfig IS NOT DISTINCT FROM settings.rolconfig AND e.rolconnlimit=r.rolconnlimit)
        FROM expected_roles e JOIN pg_authid r USING(rolname) JOIN pg_roles settings USING(rolname);`);
    if (recovered.code !== 0) throw new Error(recovered.error);
    expect(recovered.code).toBe(0); expect(recovered.out).toContain('roles_preserved=true');
    expect((await authDb`SELECT count(*) FROM volta.devices`).length).toBe(1);
    const code = await auth.createPairingCode(); expect((await pair(code)).status).toBe(200);
    } finally { await restore(); }
    const after = await owner`SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('volta_reader','volta_auth')`;
    expect(after).toEqual(before);
  });
  test('both entry scripts reject non-inherited superuser membership and database CREATE', async () => {
    await owner`CREATE ROLE recovery_probe_super SUPERUSER NOLOGIN`;
    try {
      await owner`GRANT recovery_probe_super TO volta_auth WITH INHERIT FALSE`;
      for (const entry of ['bootstrap.sql','auth-recover.sql']) {
        const result = await runAdmin(entry); expect(result.code).not.toBe(0); expect(result.error).toContain('inherit unsafe privileges');
      }
      await owner`REVOKE recovery_probe_super FROM volta_auth`;
      await owner`GRANT CREATE ON DATABASE volta_test TO volta_auth`;
      for (const entry of ['bootstrap.sql','auth-recover.sql']) {
        const result = await runAdmin(entry); expect(result.code).not.toBe(0); expect(result.error).toContain('inherit unsafe privileges');
      }
      const [grants] = await owner`SELECT has_database_privilege('volta_auth',current_database(),'CREATE') AS present`;
      expect(grants!.present).toBe(true); // The guard fails closed without altering the administrator's grant.
      await owner`REVOKE CREATE ON DATABASE volta_test FROM volta_auth`;
      expect((await runAdmin('auth-recover.sql')).code).toBe(0);
    } finally {
      await owner`REVOKE recovery_probe_super FROM volta_auth`;
      await owner`REVOKE CREATE ON DATABASE volta_test FROM volta_auth`;
      await owner`DROP ROLE recovery_probe_super`;
    }
  });
  test('auth role can write only auth records, not TeslaMate data or private tokens', async () => {
    expect((await authDb`SELECT count(*) FROM volta.devices`).length).toBe(1);
    await expect(Promise.resolve(authDb`SELECT * FROM public.cars`)).rejects.toBeDefined();
    await expect(Promise.resolve(authDb`UPDATE public.cars SET name = 'bad' WHERE id=1`)).rejects.toBeDefined();
    await expect(Promise.resolve(authDb`SELECT * FROM private.tokens`)).rejects.toBeDefined();
    await expect(Promise.resolve(authDb`CREATE TABLE public.should_not_exist (id integer)`)).rejects.toBeDefined();
  });
});

describe('service log and charger locations', () => {
  const write = (path: string, body: object) => request(path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  test('authentication, validation, persistence and vehicle ownership', async () => {
    for (const path of ['/v1/vehicles/1/service','/v1/vehicles/1/charger-locations','/v1/vehicles/1/charger-locations/g:1/sessions']) expect((await request(path,{},false)).status).toBe(401);
    expect((await request('/v1/vehicles/999/service')).status).toBe(404);
    const path='/v1/vehicles/1/service';
    expect((await write(path,{name:'Filter'})).status).toBe(400);
    expect((await json(path)).items).toEqual([]);
    const item=await (await write(path,{name:'Rotation',intervalKm:1000})).json() as any;
    expect((await write(`${path}/${item.id}/events`,{completedAt:'2026-01-01T00:00:00Z',odometerKm:10000})).status).toBe(201);
    expect((await write(`${path}/${item.id}/events`,{completedAt:'2025-01-01T00:00:00Z',odometerKm:9000})).status).toBe(201);
    const restarted=createApp(auth,telemetry,()=>{},null,null,new ServiceLog(authDb));
    const response=await restarted.request(path,{headers:{Authorization:`Bearer ${token}`}});
    const state=await response.json() as any;
    expect(state.events).toHaveLength(2); expect(state.items[0].nextOdometerKm).toBe(11000);
    expect(state.odometerKm).toBe(10090); expect(state.items[0].remainingKm).toBe(910);
    expect((await write(`/v1/vehicles/3/service/${item.id}/events`,{completedAt:'2026-01-01T00:00:00Z'})).status).toBe(404);
    expect((await json('/v1/vehicles/3/service')).items).toEqual([]);
  });
  test('charger aggregate and sessions preserve scope and unknown totals', async () => {
    const locations=await json('/v1/vehicles/1/charger-locations');
    expect(locations).toHaveLength(1); expect(locations[0]).toMatchObject({id:'g:1',sessionCount:1,energyAddedKwh:21,cost:4.8,avgPowerKw:24});
    expect((await json('/v1/vehicles/1/charger-locations/g:1/sessions')).items.map((s:any)=>s.id)).toEqual([1]);
    expect((await json('/v1/vehicles/3/charger-locations/g:1/sessions')).items).toEqual([]);
    expect((await json('/v1/vehicles/3/charger-locations'))[0].cost).toBeNull();
    await owner`UPDATE public.charging_processes SET charge_energy_added=NULL,cost=NULL WHERE id=1`;
    const unknown=await json('/v1/vehicles/1/charger-locations'); expect(unknown[0].energyAddedKwh).toBeNull(); expect(unknown[0].cost).toBeNull();
  });
  test('pagination cursors are bound to location and vehicle', async () => {
    await owner`INSERT INTO public.charging_processes(id,car_id,position_id,start_date,geofence_id) SELECT 100,car_id,position_id,start_date+interval '1 minute',geofence_id FROM public.charging_processes WHERE id=1`;
    const first=await json('/v1/vehicles/1/charger-locations/g:1/sessions?limit=1'); expect(first.nextCursor).not.toBeNull();
    const next=await json(`/v1/vehicles/1/charger-locations/g:1/sessions?limit=1&cursor=${first.nextCursor}`); expect(next.items[0].id).not.toBe(first.items[0].id);
    expect((await request(`/v1/vehicles/3/charger-locations/g:1/sessions?cursor=${first.nextCursor}`)).status).toBe(400);
    expect((await request(`/v1/vehicles/1/charger-locations/a:1/sessions?cursor=${first.nextCursor}`)).status).toBe(400);
  });
  test('average input power includes short and fractional-hour sessions', async () => {
    await owner`UPDATE public.charging_processes SET duration_min=45,charge_energy_used=30 WHERE id=1`;
    let row=(await json('/v1/vehicles/1/charger-locations'))[0]; expect(row.avgPowerKw).toBeCloseTo(40); expect(row.powerSessionCount).toBe(1);
    await owner`UPDATE public.charging_processes SET duration_min=90 WHERE id=1`;
    row=(await json('/v1/vehicles/1/charger-locations'))[0]; expect(row.avgPowerKw).toBeCloseTo(20);
  });
  test('service corrections and deletion preserve vehicle boundaries', async () => {
    const path='/v1/vehicles/1/service';
    const item=await (await write(path,{name:'Rotation',intervalKm:1000})).json() as any;
    const event=await (await write(`${path}/${item.id}/events`,{completedAt:'2026-01-01T00:00:00Z',odometerKm:99999})).json() as any;
    const patch = (p:string,b:object)=>request(p,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
    expect((await patch(`/v1/vehicles/3/service/${item.id}`,{name:'Bad',intervalKm:1})).status).toBe(404);
    expect((await patch(`/v1/vehicles/3/service-events/${event.id}`,{completedAt:'2026-01-01T00:00:00Z',odometerKm:1})).status).toBe(404);
    expect((await patch(`${path}/${item.id}`,{name:'Updated rotation',intervalKm:2000})).status).toBe(200);
    expect((await patch(`/v1/vehicles/1/service-events/${event.id}`,{completedAt:'2026-01-01T00:00:00Z',odometerKm:10000})).status).toBe(200);
    expect((await json(path)).items[0].remainingKm).toBe(1910);
    expect((await request(`/v1/vehicles/3/service-events/${event.id}`,{method:'DELETE'})).status).toBe(404);
    expect((await request(`/v1/vehicles/1/service-events/${event.id}`,{method:'DELETE'})).status).toBe(204);
    expect((await json(path)).items[0].remainingKm).toBeNull();
    await write(`${path}/${item.id}/events`,{completedAt:'2026-01-01T00:00:00Z',odometerKm:10000});
    expect((await request(`${path}/${item.id}`,{method:'DELETE'})).status).toBe(204);
    expect((await json(path)).items).toEqual([]); expect((await json(path)).events).toEqual([]);
  });

  test('service includes the newest odometer even without battery-range data',async()=>{
    await owner`INSERT INTO public.positions(id,car_id,date,latitude,longitude,odometer)
      SELECT 100,car_id,now() AT TIME ZONE 'UTC'-interval '1 second',latitude,longitude,20000 FROM public.positions WHERE id=1`;
    expect((await json('/v1/vehicles/1/service')).odometerKm).toBe(20000);
  });
  test('chunked oversized service input retains the 413 body-limit response',async()=>{
    const stream=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(' '.repeat(5000)));controller.close();}});
    const response=await request('/v1/vehicles/1/service',{method:'POST',body:stream}); expect(response.status).toBe(413);
  });

});

describe('drive list parity inputs', () => {
  test('cities use local address metadata; prices are energy-weighted before the drive', async () => {
    await owner`UPDATE addresses SET city='Palo Alto', neighbourhood='Synthetic District'`;
    await owner`UPDATE charging_processes SET end_date=(SELECT start_date-interval '1 hour' FROM drives WHERE id=1), cost=4,charge_energy_added=20 WHERE id=1`;
    const d=await json('/v1/drives/1');
    expect(d.startCity).toBe('Palo Alto'); expect(d.endCity).toBe('Palo Alto');
    expect(d.electricityRatePerKwh).toBeCloseTo(.2); expect(d.rateCurrency).toBe('USD');
    expect(d.energySource).toBe('teslamate_rated_range'); expect(d.driveScore).toBeGreaterThan(0);
    const listed=(await json('/v1/vehicles/1/drives')).items.find((r:any)=>r.id===1);
    expect(listed.route).toEqual(d.route); expect(d.route.length).toBeLessThanOrEqual(64);
    await owner`UPDATE addresses SET city=NULL`;
    expect((await json('/v1/drives/1')).startCity).toBeTruthy();
  });
  test('prices retain weighted, inclusive timestamp and vehicle fences across the page', async () => {
    await owner`UPDATE charging_processes SET cost=NULL`;
    await owner`INSERT INTO charging_processes(id,car_id,position_id,start_date,end_date,cost,charge_energy_added)
      SELECT 100+n,1,1,d.start_date-interval '1 hour',d.start_date+offset_seconds*interval '1 second',cost,energy
      FROM drives d CROSS JOIN (VALUES (1,-1,4,20),(2,0,9,30),(3,0,0,10),(4,1,1000,1),
        (5,-1,-5,10),(6,-1,5,0),(7,-1,NULL,10)) v(n,offset_seconds,cost,energy) WHERE d.id=1`;
    await owner`INSERT INTO charging_processes(id,car_id,position_id,start_date,end_date,cost,charge_energy_added)
      SELECT 200,3,11,start_date-interval '1 hour',start_date,1000,1 FROM drives WHERE id=1`;
    const detail=await json('/v1/drives/1');
    expect(detail.electricityRatePerKwh).toBeCloseTo(13/60);
    const page=(await json('/v1/vehicles/1/drives')).items;
    for (const drive of page) {
      const [expected]=await owner`SELECT sum(cost)/NULLIF(sum(charge_energy_added),0) AS rate
        FROM charging_processes WHERE car_id=1 AND end_date<=${drive.start}::timestamp
        AND cost>=0 AND charge_energy_added>0`;
      expect(drive.electricityRatePerKwh).toBeCloseTo(expected!.rate);
    }
    const noCurrency:any=await new Telemetry(reader).drive(1);
    expect(noCurrency.electricityRatePerKwh).toBeNull(); expect(noCurrency.rateCurrency).toBeNull();
  });
  test('eight-hour 1Hz routes stay bounded and preserve hidden gaps and endpoints without stats', async () => {
    await owner`INSERT INTO drives(id,car_id,start_date,end_date,distance,duration_min)
      VALUES (900,1,'2026-01-01 00:00:00','2026-01-01 08:00:00',400,480)`;
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude)
      SELECT 100000+n,1,900,timestamp '2026-01-01'+n*interval '1 second',37.4,-122.1
      FROM generate_series(0,28800) n WHERE n NOT BETWEEN 10001 AND 10121`;
    // Invalid GPS in the outage must not bridge the valid-point route.
    await owner`INSERT INTO positions(id,car_id,drive_id,date,latitude,longitude)
      VALUES (200000,1,900,'2026-01-01 02:48:00',91,181)`;
    const began=performance.now();
    const route=(await json('/v1/vehicles/1/drives?limit=100')).items.find((d:any)=>d.id===900).route;
    expect(performance.now()-began).toBeLessThan(3000);
    expect(route.length).toBeLessThanOrEqual(64);
    expect(route[0].t).toBe('2026-01-01T00:00:00.000Z');
    expect(route.at(-1).t).toBe('2026-01-01T08:00:00.000Z');
    expect(route[0].routeBreakBefore).toBe(false);
    expect(route.filter((p:any)=>p.routeBreakBefore)).toHaveLength(1);
    expect(route.find((p:any)=>p.routeBreakBefore).t).toBe('2026-01-01T02:50:20.000Z');
  });
  test('rated-only boundary positions work; distant interior points do not fill an endpoint', async () => {
    await owner`UPDATE drives SET start_rated_range_km=NULL,end_rated_range_km=NULL WHERE id=1`;
    await owner`UPDATE positions SET ideal_battery_range_km=NULL WHERE drive_id=1`;
    expect((await json('/v1/drives/1')).energyUsedKwh).toBeGreaterThan(0);
    await owner`UPDATE positions SET rated_battery_range_km=NULL WHERE id=3`;
    expect((await json('/v1/drives/1')).energyUsedKwh).toBeNull();
  });
});
