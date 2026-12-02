import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { downloads } from './config.js';

export const shareDir = path.join(downloads, '.shares');
export const resourceLimit = 10 * 1024 * 1024;
const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const shareLifetime = 5 * 60 * 1000;

export async function createShare(file, baseUrl = process.env.KEATS_PUBLIC_URL, { allowResource = true } = {}) {
  const configuredUrl = String(baseUrl || '').trim();
  const base = configuredUrl ? new URL(configuredUrl) : null;
  if (base && (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash)) throw new Error('KEATS_PUBLIC_URL must be an HTTPS URL without credentials, query or fragment.');
  if (path.dirname(file.path) !== downloads) throw new Error('Cannot share a file outside the download directory.');
  const id = randomUUID();
  const expiresAt = Date.now() + shareLifetime;
  await fs.mkdir(shareDir, { recursive: true, mode: 0o700 });
  const record = {
    name: path.basename(file.path),
    contentType: file.contentType,
    expiresAt,
    resourceAllowed: allowResource,
    httpAllowed: Boolean(base),
  };
  await fs.writeFile(path.join(shareDir, `${id}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  return { ...(base ? { url: new URL(`download/${id}`, base.href.endsWith('/') ? base : `${base.href}/`).href } : {}), ...(allowResource ? { resourceUri: `keats://download/${id}` } : {}), expiresAt: new Date(expiresAt).toISOString() };
}

export async function readSharedResource(id) {
  if (typeof id !== 'string' || !tokenPattern.test(id)) throw new Error('Invalid resource.');
  const record = JSON.parse(await fs.readFile(path.join(shareDir, `${id}.json`), 'utf8'));
  if (record.resourceAllowed === false) throw new Error('Resource unavailable.');
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now() || typeof record.name !== 'string' || path.basename(record.name) !== record.name) throw new Error('Resource expired or unavailable.');
  const file = await fs.open(path.join(downloads, record.name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > resourceLimit) throw new Error('Resource exceeds the 10 MiB MCP limit or is unavailable.');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error('Resource changed while reading.');
    const mimeType = typeof record.contentType === 'string' ? record.contentType.split(';')[0] || 'application/octet-stream' : 'application/octet-stream';
    return mimeType === 'text/plain' ? { mimeType, text: buffer.toString('utf8') } : { mimeType, blob: buffer.toString('base64') };
  } finally { await file.close(); }
}
