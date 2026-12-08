// Operator commands. Secrets go in through stdin or out to a 0600 file;
// nothing secret is printed.
//   bun src/cli.ts set-device-token < token-file   store the volta-api device token
//   bun src/cli.ts new-bearer <out-file>           mint the MCP bearer secret
import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { SecretStore, parseKey, sha256Hex } from './secrets';

const dataDir = process.env.VOLTA_MCP_DATA_DIR;
if (!dataDir) throw new Error('VOLTA_MCP_DATA_DIR is required');
const store = new SecretStore(dataDir, parseKey(process.env.VOLTA_MCP_ENCRYPTION_KEY));
const [command, arg] = process.argv.slice(2);

if (command === 'set-device-token') {
  const token = (await Bun.stdin.text()).trim();
  if (token.length < 16 || /\s/.test(token)) throw new Error('expected one device token on stdin');
  await store.save({ ...await store.load(), voltaDeviceToken: token });
  console.log('device token stored (encrypted)');
} else if (command === 'new-bearer' && arg) {
  const bearer = randomBytes(32).toString('base64url');
  const file = await open(arg, 'wx', 0o600); // refuses to overwrite
  try { await file.writeFile(bearer + '\n'); } finally { await file.close(); }
  await store.save({ ...await store.load(), bearerSha256: sha256Hex(bearer) });
  console.log(`new bearer written to ${arg}; only its hash is stored. Restart volta-mcp to apply.`);
} else {
  console.error('usage: cli.ts set-device-token < file | new-bearer <out-file>');
  process.exit(2);
}
