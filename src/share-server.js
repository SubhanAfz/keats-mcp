import './env.js';
import fs from 'node:fs/promises';
import http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { cleanupExpiredShares, openSharedFile, shareDir, stripUuidPrefix, tokenPattern } from './shares.js';

function encodeContentDisposition(filename) {
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="download"; filename*=UTF-8''${encoded}`;
}

function parseToken(req) {
  if (!req.method || !['GET', 'HEAD'].includes(req.method)) return null;
  const pathname = (req.url || '').split('?', 1)[0];
  const match = /^\/download\/([^/?#]+)$/.exec(pathname);
  return match && tokenPattern.test(match[1]) ? match[1] : null;
}

async function handleRequest(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const token = parseToken(req);
  if (!token) {
    res.writeHead(404).end();
    return;
  }
  let handle;
  try {
    const opened = await openSharedFile(token, 'http');
    handle = opened.handle;
    const { stat, record } = opened;
    const name = stripUuidPrefix(record.name);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': encodeContentDisposition(name),
    });
    if (req.method === 'HEAD') {
      await handle.close();
      res.end();
      return;
    }
    await pipeline(handle.createReadStream(), res);
  } catch {
    await handle?.close().catch(() => {});
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  }
}

const server = http.createServer(handleRequest);
await fs.mkdir(shareDir, { recursive: true, mode: 0o700 });
await cleanupExpiredShares();
setInterval(() => void cleanupExpiredShares().catch(() => {}), 60_000).unref();
const rawPort = process.env.KEATS_SHARE_PORT?.trim();
const port = rawPort ? Number(rawPort) : 8787;
const host = process.env.KEATS_SHARE_HOST || '127.0.0.1';
server.listen(port, host, () => {
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`;
  console.log(`KEATS download service ready (${bound})`);
});
