// Runs deploy/mcp/install.sh end to end under a path prefix, with stub
// tailscale/docker/systemctl/runuser/useradd/id/chown commands, the fake
// volta-api for pairing, and curl's tailnet URL routed to the local service.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeVolta } from './fake-volta';

const SCRIPT = join(import.meta.dir, '..', '..', 'deploy', 'mcp', 'install.sh');
const DNS = 'volta.example.ts.net';
const LISTEN = 18860;
let fake: ReturnType<typeof startFakeVolta>;
let base: string, bin: string, state: string;

const stubs: Record<string, string> = {
  // One file per published port under routes/; serve.json, when a test writes
  // it, stands in for routes owned by something else.
  tailscale: `
[ -n "$STUB_TS_DOWN" ] && { echo "tailscale is down" >&2; exit 1; }
mkdir -p "$STUB_STATE/routes"
case "$*" in
  "status --json") echo '{"Self":{"DNSName":"${DNS}."}}' ;;
  "serve status --json") cat "$STUB_STATE/serve.json" 2>/dev/null || bun -e '
    const { readdirSync, readFileSync } = require("node:fs"); const dir = process.env.STUB_STATE + "/routes"; const j = { TCP: {}, Web: {} };
    for (const f of readdirSync(dir)) { const r = JSON.parse(readFileSync(dir + "/" + f, "utf8")); Object.assign(j.TCP, r.TCP); Object.assign(j.Web, r.Web); }
    console.log(JSON.stringify(j));' ;;
  "serve --bg --https="*) port=\${3#--https=}; printf '{"TCP":{"%s":{"HTTPS":true}},"Web":{"${DNS}:%s":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "$port" "$port" "$4" >"$STUB_STATE/routes/$port.json" ;;
  "serve --https="*" off") port=\${2#--https=}; rm -f "$STUB_STATE/routes/$port.json" ;;
  *) echo "unexpected tailscale $*" >&2; exit 9 ;;
esac`,
  docker: `
case "$1" in
  ps) echo cid123 ;;
  exec) echo "Pairing code (valid 10 minutes, single use): ABCDEFGH" ;;
esac`,
  systemctl: `
stop() { [ -f "$STUB_STATE/pid" ] && kill "$(cat "$STUB_STATE/pid")" 2>/dev/null; rm -f "$STUB_STATE/pid"; }
case "$*" in
  "restart volta-mcp") stop; VOLTA_HOME="$VOLTA_MCP_ROOT/var/lib/volta-mcp" nohup "$VOLTA_MCP_ROOT/usr/local/bin/volta-mcp" serve >"$STUB_STATE/serve.log" 2>&1 & echo $! >"$STUB_STATE/pid" ;;
  "disable --now volta-mcp") stop ;;
esac`,
  runuser: 'shift 3; exec "$@"',
  useradd: 'touch "$STUB_STATE/user"',
  id: '[ -f "$STUB_STATE/user" ]',
  chown: 'exit 0',
  timedatectl: 'echo America/Los_Angeles',
  curl: `
args=()
for a in "$@"; do
  case $a in https://${DNS}:*) rest=\${a#https://${DNS}:}; port=\${rest%%/*}; args+=("http://127.0.0.1:${LISTEN}/\${rest#*/}" -H "Host: ${DNS}:$port") ;; *) args+=("$a") ;; esac
done
exec /usr/bin/curl "\${args[@]}"`,
};

async function install(root: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn(['bash', SCRIPT, ...args], {
    env: {
      PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME!, TMPDIR: base,
      VOLTA_MCP_ROOT: root, VOLTA_MCP_API_URL: fake.url, VOLTA_MCP_LISTEN_PORT: String(LISTEN), STUB_STATE: state, ...extraEnv,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const log = await readFile(join(state, 'log'), 'utf8').catch(() => '');
  return { out: stdout + stderr, code, log };
}

beforeAll(async () => {
  fake = startFakeVolta();
  base = await mkdtemp(join(tmpdir(), 'volta-install-'));
  bin = join(base, 'bin'); state = join(base, 'state');
  await mkdir(bin); await mkdir(state);
  for (const [name, body] of Object.entries(stubs)) {
    const path = join(bin, name);
    await writeFile(path, `#!/usr/bin/env bash\necho "${name} $*" >>"$STUB_STATE/log"\n${body}\n`);
    await chmod(path, 0o755);
  }
});
afterAll(async () => {
  await Bun.spawn(['bash', join(bin, 'systemctl'), 'disable', '--now', 'volta-mcp'], { env: { ...process.env, STUB_STATE: state } }).exited;
  fake.stop();
  await rm(base, { recursive: true, force: true });
});

describe('install.sh', () => {
  const root = () => join(base, 'root');

  test('dry run changes nothing', async () => {
    const r = await install(join(base, 'dry'), ['--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`https://${DNS}:8862/mcp (free)`);
    expect(r.out).toContain(`VOLTA_MCP_ALLOWED_HOSTS=${DNS}:8862,${DNS}`);
    expect(existsSync(join(base, 'dry', 'usr'))).toBe(false);
    expect(existsSync(join(base, 'dry', 'var'))).toBe(false);
  }, 60_000);

  test('first run: build, pair, bearer, service, tailnet-only serve, verified through the tailnet URL', async () => {
    const r = await install(root());
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('OK: vehicle 1, battery 72%');
    expect(r.out).toContain(`OK: MCP answers at https://${DNS}:8862/mcp with the bearer, and refuses without it.`);
    const home = join(root(), 'var/lib/volta-mcp');
    const bearer = (await readFile(join(home, 'grok-bearer'), 'utf8')).trim();
    expect(r.out).not.toContain(bearer);
    expect((await stat(join(home, 'grok-bearer'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, 'config.env'))).mode & 0o777).toBe(0o600);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(home, 'config.env'), 'utf8')).toContain('VOLTA_TIME_ZONE=America/Los_Angeles');
    expect(existsSync(join(root(), 'etc/systemd/system/volta-mcp.service'))).toBe(true);
    expect(r.log).toContain(`tailscale serve --bg --https=8862 http://127.0.0.1:${LISTEN}`);
    expect(r.log).not.toContain('funnel');
    expect(await readFile(join(root(), 'etc/volta-mcp/serve-port'), 'utf8')).toBe('8862\n');
    expect((await stat(join(root(), 'etc/volta-mcp/serve-port'))).mode & 0o777).toBe(0o644);
  }, 60_000);

  test('second run keeps the pairing, bearer and serve route', async () => {
    const bearer = await readFile(join(root(), 'var/lib/volta-mcp/grok-bearer'), 'utf8');
    const r = await install(root());
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('Keeping the existing bearer');
    expect(await readFile(join(root(), 'var/lib/volta-mcp/grok-bearer'), 'utf8')).toBe(bearer);
    expect(r.log.match(/docker exec/g)).toHaveLength(1);
    expect(r.log.match(/tailscale serve --bg/g)).toHaveLength(1);
  }, 60_000);

  test('refuses a port another serve route uses, and any Funnel', async () => {
    await writeFile(join(state, 'serve.json'), JSON.stringify({ TCP: { 8862: { HTTPS: true } }, Web: { [`${DNS}:8862`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } }));
    const taken = await install(root());
    expect([taken.code, taken.out.includes('already uses port 8862')]).toEqual([1, true]);
    await writeFile(join(state, 'serve.json'), JSON.stringify({ AllowFunnel: { [`${DNS}:8862`]: true } }));
    const funnel = await install(root());
    expect([funnel.code, funnel.out.includes('Funnel')]).toEqual([1, true]);
    await rm(join(state, 'serve.json'));
  }, 60_000);

  test('--port moves the route and removes the old one; reruns keep the recorded port', async () => {
    const moved = await install(root(), ['--port', '8870']);
    expect(moved.code, moved.out).toBe(0);
    expect(moved.out).toContain(`OK: MCP answers at https://${DNS}:8870/mcp`);
    expect(moved.out).toContain('Removed the old route on port 8862.');
    expect([existsSync(join(state, 'routes/8862.json')), existsSync(join(state, 'routes/8870.json'))]).toEqual([false, true]);
    expect(await readFile(join(root(), 'etc/volta-mcp/serve-port'), 'utf8')).toBe('8870\n');
    expect((await install(root(), ['--dry-run'])).out).toContain(`https://${DNS}:8870/mcp (ours)`);
    const back = await install(root(), ['--port', '8862']);
    expect(back.code, back.out).toBe(0);
    expect([existsSync(join(state, 'routes/8862.json')), existsSync(join(state, 'routes/8870.json'))]).toEqual([true, false]);
  }, 120_000);

  test('a bad recorded port is refused', async () => {
    await mkdir(join(base, 'badport/etc/volta-mcp'), { recursive: true });
    await writeFile(join(base, 'badport/etc/volta-mcp/serve-port'), '99999\n');
    const r = await install(join(base, 'badport'), ['--dry-run']);
    expect([r.code, r.out.includes('bad port')]).toEqual([1, true]);
  });

  test('uninstall still stops the service when Tailscale is down', async () => {
    await mkdir(join(base, 'down/etc/systemd/system'), { recursive: true });
    await writeFile(join(base, 'down/etc/systemd/system/volta-mcp.service'), '');
    const r = await install(join(base, 'down'), ['--uninstall'], { STUB_TS_DOWN: '1' });
    expect([r.code, r.out.includes('left as is')], r.out).toEqual([0, true]);
    expect(existsSync(join(base, 'down/etc/systemd/system/volta-mcp.service'))).toBe(false);
    expect(existsSync(join(state, 'routes/8862.json'))).toBe(true);
  });

  test('uninstall leaves a serve route that is not ours', async () => {
    const foreign = JSON.stringify({ TCP: { 8862: { HTTPS: true } }, Web: { [`${DNS}:8862`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } });
    await writeFile(join(state, 'serve.json'), foreign);
    const r = await install(join(base, 'other'), ['--uninstall']);
    expect([r.code, r.out.includes('left as is')]).toEqual([0, true]);
    expect(await readFile(join(state, 'serve.json'), 'utf8')).toBe(foreign);
    await rm(join(state, 'serve.json'));
  }, 60_000);

  test('uninstall (no --port needed) stops the service, removes the unit, port file and serve route', async () => {
    const r = await install(root(), ['--uninstall']);
    expect(r.code).toBe(0);
    expect(existsSync(join(root(), 'etc/systemd/system/volta-mcp.service'))).toBe(false);
    expect(existsSync(join(root(), 'etc/volta-mcp'))).toBe(false);
    expect(existsSync(join(root(), 'var/lib/volta-mcp/grok-bearer'))).toBe(true); // state is kept
    expect(existsSync(join(state, 'routes/8862.json'))).toBe(false);
    expect(existsSync(join(state, 'pid'))).toBe(false);
  }, 60_000);
});
