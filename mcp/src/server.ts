// Minimal MCP Streamable HTTP endpoint (spec 2025-03-26 and later) for a
// tools-only server. Every POST is answered with a single application/json
// body, which the spec allows; there is no server-initiated stream, so GET
// returns 405. No dependencies, to keep the attack surface small.
import { randomBytes } from 'node:crypto';
import { matchesDigest } from './secrets';
import { SUPPORTED_VERSIONS, dispatch, initializeResult, negotiate, rpcError } from './rpc';
import type { Tools } from './tools';

const MAX_BODY = 64 * 1024;
const MAX_SESSIONS = 32;
const SESSION_IDLE_MS = 12 * 60 * 60_000;

export type ServerOptions = {
  tools: Tools;
  bearerSha256: () => string | undefined;
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
  now: () => number;
  path?: string;
};

type Session = { version: string; lastSeen: number };
type Json = Record<string, unknown>;

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

export function createHandler(o: ServerOptions) {
  const path = o.path ?? '/mcp';
  const sessions = new Map<string, Session>();

  const sweep = () => {
    const cutoff = o.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff) sessions.delete(id);
  };

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // DNS-rebinding protection: the Host must be one we serve, and a browser
    // Origin, when present, must be explicitly allowed.
    const host = request.headers.get('host')?.toLowerCase() ?? '';
    if (!o.allowedHosts.has(host)) return json(403, { error: 'host_not_allowed' });
    const origin = request.headers.get('origin');
    if (origin !== null && !o.allowedOrigins.has(origin)) return json(403, { error: 'origin_not_allowed' });
    if (url.pathname !== path) return json(404, { error: 'not_found' });

    const auth = request.headers.get('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !matchesDigest(token, o.bearerSha256())) {
      return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="volta-mcp"' });
    }

    sweep();
    const sessionId = request.headers.get('mcp-session-id');
    if (request.method === 'DELETE') {
      if (!sessionId || !sessions.delete(sessionId)) return json(404, { error: 'unknown_session' });
      return new Response(null, { status: 204 });
    }
    if (request.method === 'GET') return json(405, { error: 'no_server_stream' }, { Allow: 'POST, DELETE' });
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST, DELETE' });

    const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (type !== 'application/json') return json(415, rpcError(null, -32600, 'Content-Type must be application/json'));
    const accept = request.headers.get('accept') ?? '';
    if (!/application\/json|\*\/\*/.test(accept)) return json(406, rpcError(null, -32600, 'Accept must include application/json'));
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY) return json(413, rpcError(null, -32600, 'Request too large'));
    // Read at most MAX_BODY bytes, whatever Content-Length claimed.
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (request.body) {
      const reader = request.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY) { await reader.cancel(); return json(413, rpcError(null, -32600, 'Request too large')); }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');

    let message: unknown;
    try { message = JSON.parse(text); } catch { return json(400, rpcError(null, -32700, 'Parse error')); }
    if (Array.isArray(message)) return json(400, rpcError(null, -32600, 'Batching is not supported'));
    if (!message || typeof message !== 'object' || (message as Json).jsonrpc !== '2.0') return json(400, rpcError(null, -32600, 'Invalid Request'));
    const m = message as Json;
    const hasId = 'id' in m && (typeof m.id === 'string' || typeof m.id === 'number');

    if (m.method === 'initialize') {
      if (!hasId) return json(400, rpcError(null, -32600, 'initialize must be a request'));
      const version = negotiate((m.params as Json | undefined)?.protocolVersion);
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
        if (oldest) sessions.delete(oldest[0]);
      }
      const id = randomBytes(24).toString('base64url');
      sessions.set(id, { version, lastSeen: o.now() });
      return json(200, { jsonrpc: '2.0', id: m.id, result: initializeResult(version) }, { 'Mcp-Session-Id': id });
    }

    if (!sessionId) return json(400, rpcError(hasId ? m.id : null, -32600, 'Mcp-Session-Id header is required'));
    const session = sessions.get(sessionId);
    if (!session) return json(404, rpcError(hasId ? m.id : null, -32001, 'Session not found; initialize again'));
    const headerVersion = request.headers.get('mcp-protocol-version');
    if (headerVersion !== null && !SUPPORTED_VERSIONS.includes(headerVersion)) return json(400, rpcError(hasId ? m.id : null, -32600, 'Unsupported MCP-Protocol-Version'));
    session.lastSeen = o.now();

    // Notifications and responses from the client need no reply.
    if (!hasId || typeof m.method !== 'string') return new Response(null, { status: 202 });

    return json(200, await dispatch(m, o.tools));
  };
}
