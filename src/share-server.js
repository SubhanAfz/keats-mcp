import http from 'node:http';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { downloads } from './config.js';
import { shareDir } from './shares.js';

const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function cleanup() {
  let names;
  try { names = await fs.readdir(shareDir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await Promise.all(names.filter(name => tokenPattern.test(name.slice(0, -5)) && name.endsWith('.json')).map(async name => {
    const file = path.join(shareDir, name);
    try { const record = JSON.parse(await fs.readFile(file, 'utf8')); if (!Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now()) await fs.rm(file, { force: true }); } catch (error) { if (error.code !== 'ENOENT') await fs.rm(file, { force: true }); }
  }));
}
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const match = /^\/download\/([^/?#]+)$/.exec((req.url || '').split('?', 1)[0]);
  if (!['GET', 'HEAD'].includes(req.method) || !match || !tokenPattern.test(match[1])) { res.writeHead(404).end(); return; }
  let handle;
  try {
    const record = JSON.parse(await fs.readFile(path.join(shareDir, `${match[1]}.json`), 'utf8'));
    // Records created before the HTTP flag keep their original expiry.
    const { httpAllowed = true } = record;
    if (httpAllowed !== true) { res.writeHead(404).end(); return; }
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now() || typeof record.name !== 'string' || path.basename(record.name) !== record.name) throw new Error('Invalid or expired link');
    handle = await fs.open(path.join(downloads, record.name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Not a file');
    const name = record.name.replace(/^[0-9a-f-]{36}-/i, '');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size, 'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}` });
    if (req.method === 'HEAD') { await handle.close(); res.end(); return; }
    await pipeline(handle.createReadStream(), res);
  } catch {
    await handle?.close().catch(() => {});
    if (!res.headersSent) res.writeHead(404).end(); else res.destroy();
  }
});
await fs.mkdir(shareDir, { recursive: true, mode: 0o700 });
await cleanup();
setInterval(() => void cleanup().catch(() => {}), 60_000).unref();
server.listen(Number(process.env.KEATS_SHARE_PORT || 8787), process.env.KEATS_SHARE_HOST || '127.0.0.1', () => console.log('KEATS download service ready')); 
