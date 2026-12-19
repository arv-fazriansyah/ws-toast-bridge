import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signClientToken } from '../src/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientId = (process.argv[2] || '').trim();

if (!clientId) {
  console.error('Usage: node scripts/make-token.mjs <client_id>');
  console.error('Contoh: node scripts/make-token.mjs pc-gudang');
  process.exit(1);
}

const varsText = readFileSync(path.join(ROOT, '.dev.vars'), 'utf8');
const m = varsText.match(/^AGENT_SECRET=(.*)$/m);
if (!m) {
  console.error('AGENT_SECRET tidak ditemukan di .dev.vars');
  process.exit(1);
}

const token = await signClientToken(m[1].trim(), clientId);
console.log(token);
