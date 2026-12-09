// MCP over stdio: newline-delimited JSON-RPC on stdin/stdout, as started by an
// agent host (Claude Code, T3 Code, Codex). Only protocol messages go to
// stdout; diagnostics go to stderr. No network listener.
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { dispatch, initializeResult, isRequest, negotiate, rpcError } from './rpc';
import type { Tools } from './tools';

const MAX_LINE = 256 * 1024;

export function serveStdio(tools: Tools, input: Readable = process.stdin, output: Writable = process.stdout) {
  const write = (message: unknown) => { output.write(JSON.stringify(message) + '\n'); };
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();

  lines.on('line', line => {
    if (!line.trim()) return;
    if (line.length > MAX_LINE) { write(rpcError(null, -32600, 'Message too large')); return; }
    let message: unknown;
    try { message = JSON.parse(line); } catch { write(rpcError(null, -32700, 'Parse error')); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || (message as Record<string, unknown>).jsonrpc !== '2.0') {
      write(rpcError(null, -32600, 'Invalid Request'));
      return;
    }
    const m = message as Record<string, unknown>;
    if (!isRequest(m)) return; // notifications and client responses need no reply
    if (m.method === 'initialize') {
      write({ jsonrpc: '2.0', id: m.id, result: initializeResult(negotiate((m.params as Record<string, unknown> | undefined)?.protocolVersion)) });
      return;
    }
    // Requests run concurrently so a slow command doesn't block ping or reads.
    const task = dispatch(m, tools).then(write, () => write(rpcError(m.id, -32603, 'Internal error')))
      .finally(() => pending.delete(task));
    pending.add(task);
  });

  // Resolves once stdin closes and every in-flight request has answered.
  return new Promise<void>(resolve => lines.on('close', async () => { await Promise.all(pending); resolve(); }));
}
