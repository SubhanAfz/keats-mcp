import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { downloads } from './config.js';
import { openNoFollow, writePrivateJson } from './session.js';

export const shareDir = path.join(downloads, '.shares');
export const resourceLimit = 10 * 1024 * 1024;
export const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const shareLifetime = 5 * 60 * 1000;

export function stripUuidPrefix(name) {
  return name.replace(/^[0-9a-f-]{36}-/i, '');
}

export function normalizeMimeType(contentType) {
  const raw = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
  return raw || 'application/octet-stream';
}

export function parsePublicUrl(baseUrl) {
  const configuredUrl = String(baseUrl ?? '').trim();
  if (!configuredUrl) return null;
  const base = new URL(configuredUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('KEATS_PUBLIC_URL must be an HTTPS URL without credentials, query or fragment.');
  }
  return base;
}

export function isValidShareRecord(record) {
  return (
    Boolean(record) &&
    Number.isFinite(record.expiresAt) &&
    record.expiresAt > Date.now() &&
    typeof record.name === 'string' &&
    record.name.length > 0 &&
    record.name !== '.' &&
    record.name !== '..' &&
    path.basename(record.name) === record.name
  );
}

export async function cleanupExpiredShares() {
  let names;
  try {
    names = await fs.readdir(shareDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const shareFiles = names.filter(name => name.endsWith('.json') && tokenPattern.test(name.slice(0, -5)));
  await Promise.all(
    shareFiles.map(async name => {
      const file = path.join(shareDir, name);
      try {
        const record = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!isValidShareRecord(record)) {
          await fs.rm(file, { force: true });
        }
      } catch (error) {
        if (error instanceof SyntaxError) await fs.rm(file, { force: true });
      }
    }),
  );
}

export async function openSharedFile(id, mode) {
  if (typeof id !== 'string' || !tokenPattern.test(id)) throw new Error('Invalid resource.');
  let record;
  try {
    record = JSON.parse(await fs.readFile(path.join(shareDir, `${id}.json`), 'utf8'));
  } catch {
    throw new Error('Resource expired or unavailable.');
  }
  if (mode === 'http' && record?.httpAllowed !== true) throw new Error('Resource unavailable.');
  if (mode === 'resource' && record?.resourceAllowed === false) throw new Error('Resource unavailable.');
  if (!isValidShareRecord(record)) throw new Error('Resource expired or unavailable.');
  let handle;
  try {
    handle = await openNoFollow(path.join(downloads, record.name));
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Resource expired or unavailable.');
    return { handle, stat, record };
  } catch {
    await handle?.close().catch(() => {});
    throw new Error('Resource expired or unavailable.');
  }
}

export async function createShare(
  file,
  { baseUrl = process.env.KEATS_PUBLIC_URL, allowResource = true } = {},
) {
  const base = parsePublicUrl(baseUrl);
  const resolvedPath = path.resolve(file.path);
  if (path.dirname(resolvedPath) !== downloads) {
    throw new Error('Cannot share a file outside the download directory.');
  }
  if (!base && !allowResource) return;

  const id = randomUUID();
  const expiresAt = Date.now() + shareLifetime;
  await fs.mkdir(shareDir, { recursive: true, mode: 0o700 });
  await cleanupExpiredShares().catch(() => {});
  const record = {
    name: path.basename(resolvedPath),
    contentType: file.contentType,
    expiresAt,
    resourceAllowed: allowResource,
    httpAllowed: Boolean(base),
  };
  await writePrivateJson(path.join(shareDir, `${id}.json`), record);
  let shareUrl;
  if (base) {
    const baseHref = base.href.endsWith('/') ? base.href : `${base.href}/`;
    shareUrl = new URL(`download/${id}`, baseHref).href;
  }
  return {
    ...(shareUrl ? { url: shareUrl } : {}),
    ...(allowResource ? { resourceUri: `keats://download/${id}` } : {}),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

async function readBoundedFile(handle, size) {
  const chunks = [];
  // Leave room to detect growth, even when the file starts at the limit.
  let chunk = Buffer.allocUnsafe(size + 1);
  let filled = 0;
  let total = 0;
  while (true) {
    const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, total);
    if (bytesRead === 0) {
      const tail = chunk.subarray(0, filled);
      return chunks.length ? Buffer.concat([...chunks, tail], total) : tail;
    }
    total += bytesRead;
    if (total > resourceLimit) throw new Error('Resource exceeds the 10 MiB MCP limit or is unavailable.');
    filled += bytesRead;
    if (filled === chunk.length) {
      chunks.push(chunk);
      chunk = Buffer.allocUnsafe(64 * 1024);
      filled = 0;
    }
  }
}

export async function readSharedResource(id) {
  const { handle, stat, record } = await openSharedFile(id, 'resource');
  try {
    if (stat.size > resourceLimit) {
      throw new Error('Resource exceeds the 10 MiB MCP limit or is unavailable.');
    }
    const buffer = await readBoundedFile(handle, stat.size);
    const mimeType = normalizeMimeType(record.contentType);
    return mimeType === 'text/plain'
      ? { mimeType, text: buffer.toString('utf8') }
      : { mimeType, blob: buffer.toString('base64') };
  } finally {
    await handle.close();
  }
}
