import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { requestFile, readPage, persistSession } from './http.js';
import { resolveKaltura } from './kaltura.js';
import { downloads, keatsUrl } from './config.js';
import { isVideo, transcribeVideo } from './transcribe.js';

const maxBytes = 1024 * 1024 * 1024;
export async function downloadFile(value, { transcribe = false } = {}) {
  const url = keatsUrl(value);
  const video = url.pathname === '/mod/kalvidres/view.php' ? await resolveKaltura(url.href) : null;
  const response = video?.response || await requestFile(url);
  if (!response) {
    if (url.pathname === '/mod/resource/view.php') {
      const page = await readPage(url.href);
      const files = [...new Set(page.links.map(link => link.url).filter(link => {
        try {
          const candidate = keatsUrl(link);
          return candidate.pathname.startsWith('/pluginfile.php/') && candidate.pathname.includes('/mod_resource/');
        } catch { return false; }
      }))];
      if (files.length === 1) return downloadFile(files[0], { transcribe });
      if (files.length > 1) throw new Error('This resource contains multiple files. Use read_page and select a specific file link.');
    }
    throw new Error('This link returned a web page, not a file. It may require sign-in or point to an external video service.');
  }
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}). Sign in again if your session has expired.`);
  const type = response.headers.get('content-type') || '';
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) { await response.body?.cancel(); throw new Error('File exceeds the 1 GiB download limit.'); }
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
  let name;
  try { name = video?.filename || (match?.[1] ? decodeURIComponent(match[1]) : match?.[2] || decodeURIComponent(url.pathname.split('/').pop() || 'download')); } catch { name = 'download'; }
  name = path.basename(name).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^\.+$/, 'download').slice(0, 180) || 'download';
  await fs.mkdir(downloads, { recursive: true, mode: 0o700 });
  const destination = path.join(downloads, `${randomUUID()}-${name}`);
  let size = 0;
  const limit = new Transform({ transform(chunk, encoding, callback) { size += chunk.length; callback(size > maxBytes ? new Error('File exceeds the 1 GiB download limit.') : null, chunk); } });
  try {
    const { createWriteStream } = await import('node:fs');
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  } catch (error) { await fs.rm(destination, { force: true }); throw error; }
  await persistSession();
  const file = { path: destination, bytes: size, contentType: type };
  if (video || isVideo(type, name)) {
    if (transcribe) {
      try { file.transcript = { path: await transcribeVideo(destination) }; }
      catch (error) { file.transcript = { error: error.message }; }
    } else {
      file.transcript = { skipped: true };
    }
  }
  return file;
}
