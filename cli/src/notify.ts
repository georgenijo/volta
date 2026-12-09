import { appendFile, chmod } from 'node:fs/promises';
import type { Notifier } from './commands';

// Development notifier: appends approval codes to a 0600 file the operator can
// read on the host. A production notifier (push to the Volta app, or a
// tailnet-only ntfy topic) is stage 3 in docs/tesla-integration-feasibility.md.
export class FileNotifier implements Notifier {
  constructor(private readonly path: string) {}
  async send(m: { ref: string; summary: string; code: string; expiresAt: Date }) {
    await appendFile(this.path, `${new Date().toISOString()} ${m.ref} code ${m.code} until ${m.expiresAt.toISOString()}: ${m.summary}\n`, { mode: 0o600 });
    await chmod(this.path, 0o600);
  }
}

export class MemoryNotifier implements Notifier {
  readonly sent: { ref: string; summary: string; code: string; expiresAt: Date }[] = [];
  fail = false;
  async send(m: { ref: string; summary: string; code: string; expiresAt: Date }) {
    if (this.fail) throw new Error('notifier down');
    this.sent.push(m);
  }
}
