import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { context } from './browser.js';
import { downloads, keatsUrl } from './config.js';

const maxBytes = 1024 * 1024 * 1024;
export async function downloadFile(value) {
  let url = keatsUrl(value);
  const browser = await context();
  let response;
  for (let i = 0; i < 8; i++) {
    const cookies = await browser.cookies(url.href);
    response = await fetch(url, { headers: { cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') }, redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('KEATS returned a redirect without a destination.');
      url = keatsUrl(new URL(location, url).href);
      continue;
    }
    break;
  }
  if (!response || !response.ok) throw new Error(`Download failed (HTTP ${response?.status ?? 'unknown'}). Sign in again if your session has expired.`);
  const type = response.headers.get('content-type') || '';
  if (/^(text\/html|application\/xhtml\+xml)/i.test(type)) {
    await response.body?.cancel();
    throw new Error('This link returned a web page, not a file. It may require sign-in or point to an external video service.');
  }
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) { await response.body?.cancel(); throw new Error('File exceeds the 1 GiB download limit.'); }
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
  let name;
  try { name = match?.[1] ? decodeURIComponent(match[1]) : match?.[2] || decodeURIComponent(url.pathname.split('/').pop() || 'download'); } catch { name = 'download'; }
  name = path.basename(name).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^\.+$/, 'download').slice(0, 180) || 'download';
  await fs.mkdir(downloads, { recursive: true, mode: 0o700 });
  const destination = path.join(downloads, `${randomUUID()}-${name}`);
  let size = 0;
  const limit = new Transform({ transform(chunk, encoding, callback) { size += chunk.length; callback(size > maxBytes ? new Error('File exceeds the 1 GiB download limit.') : null, chunk); } });
  try {
    const { createWriteStream } = await import('node:fs');
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  } catch (error) { await fs.rm(destination, { force: true }); throw error; }
  return { path: destination, bytes: size, contentType: type };
}
