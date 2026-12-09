// Credentials at rest: one AES-256-GCM sealed JSON file, written atomically
// with 0600 permissions inside a 0700 directory. The key (base64 of 32 random
// bytes) comes from VOLTA_ENCRYPTION_KEY or a separate 0600 key file; see
// loadKey for what that does and does not protect.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type SecretState = {
  // Device token this server presents to volta-api. Tesla tokens are never
  // held here: they stay in commander's own encrypted store.
  voltaDeviceToken?: string;
  // SHA-256 of the bearer secret the MCP client (Grok Bot) must present.
  bearerSha256?: string;
};

const AAD = Buffer.from('volta-mcp-state:v1');

export function parseKey(base64: string | undefined): Buffer {
  const key = Buffer.from(base64 ?? '', 'base64');
  if (key.length !== 32) throw new Error('VOLTA_ENCRYPTION_KEY or the key file must hold base64 of exactly 32 bytes');
  return key;
}

export function sha256Hex(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// Constant-time comparison of a presented secret against a stored digest.
export function matchesDigest(presented: string, digestHex: string | undefined) {
  if (!digestHex || !/^[0-9a-f]{64}$/.test(digestHex)) return false;
  return timingSafeEqual(Buffer.from(sha256Hex(presented), 'hex'), Buffer.from(digestHex, 'hex'));
}

export class SecretStore {
  readonly path: string;
  constructor(dataDir: string, private readonly key: Buffer) {
    this.path = join(dataDir, 'state.enc');
  }

  async load(): Promise<SecretState> {
    let raw: string;
    try { raw = await readFile(this.path, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const sealed = JSON.parse(raw) as { v?: unknown; nonce?: unknown; data?: unknown; tag?: unknown };
    if (sealed.v !== 1 || typeof sealed.nonce !== 'string' || typeof sealed.data !== 'string' || typeof sealed.tag !== 'string') {
      throw new Error('state.enc has an unknown format');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.nonce, 'base64'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    // A wrong key or any tampering fails here rather than returning garbage.
    const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as SecretState;
  }

  async save(state: SecretState) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
    const body = JSON.stringify({ v: 1, nonce: nonce.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') });
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const tmp = `${this.path}.${randomBytes(6).toString('hex')}.tmp`;
    const file = await open(tmp, 'wx', 0o600);
    try { await file.writeFile(body); await file.sync(); } finally { await file.close(); }
    await rename(tmp, this.path);
    const handle = await open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

// The state key comes from VOLTA_ENCRYPTION_KEY (for example through a secret
// manager) or from $VOLTA_HOME/key, a 0600 file created on first use. The key
// file keeps the token out of backups and copies of state.enc; it does not
// protect against someone who can already read this user's files.
export async function loadKey(home: string, envKey: string | undefined, create: boolean): Promise<Buffer> {
  if (envKey) return parseKey(envKey);
  const path = join(home, 'key');
  try { return parseKey((await readFile(path, 'utf8')).trim()); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('No encryption key yet: run `volta-mcp pair <CODE>` first');
      throw error;
    }
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(key.toString('base64') + '\n'); await file.sync(); } finally { await file.close(); }
  return key;
}
