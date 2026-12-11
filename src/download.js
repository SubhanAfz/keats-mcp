import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { downloads, keatsUrl, readOnlyKeatsUrl } from './config.js';
import { persistSession, readPage, requestFile } from './http.js';
import { resolveKaltura } from './kaltura.js';
import { isVideo, transcribeVideo } from './transcribe.js';

const maxBytes = 1024 * 1024 * 1024;
const maxFilenameBytes = 180;
const streamIdleTimeoutMs = 120000;
const unsafeFilenameChars = new Set(['<', '>', ':', '"', '/', '\\', '|', '?', '*']);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function truncateUtf8(str, maxByteLength) {
  let bytes = 0;
  let result = '';
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxByteLength) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

function sanitizeFilename(rawName) {
  const base = path.basename(rawName).replace(/\p{Cf}/gu, '_');
  const cleaned = [...base]
    .map(ch => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f || unsafeFilenameChars.has(ch) ? '_' : ch;
    })
    .join('')
    .replace(/[. ]+$/, '');

  const ext = path.extname(cleaned);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  let truncated;
  if (ext && ext.length < cleaned.length && extBytes <= 32) {
    const stem = cleaned.slice(0, -ext.length);
    const trimmedStem = truncateUtf8(stem, maxFilenameBytes - extBytes).replace(/[. ]+$/, '');
    truncated = trimmedStem ? `${trimmedStem}${ext}` : truncateUtf8(cleaned, maxFilenameBytes);
  } else {
    truncated = truncateUtf8(cleaned, maxFilenameBytes);
  }
  const finalName = truncated.replace(/[. ]+$/, '');
  return finalName || 'download';
}

function decodeLatin1HeaderValue(raw) {
  try {
    return utf8Decoder.decode(Buffer.from(raw, 'latin1'));
  } catch {
    return raw;
  }
}

function resolveFilename(response, url, video) {
  if (video?.filename) return sanitizeFilename(video.filename);
  const disposition = response.headers.get('content-disposition') || '';
  const extendedMatch = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (extendedMatch?.[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(extendedMatch[1].trim()));
    } catch {
      /* Fall through to plain filename or URL path. */
    }
  }
  const plainMatch = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  const plainName = (plainMatch?.[1] || plainMatch?.[2] || '').trim();
  if (plainName) return sanitizeFilename(decodeLatin1HeaderValue(plainName));

  try {
    return sanitizeFilename(decodeURIComponent(url.pathname.split('/').pop() || 'download'));
  } catch {
    return 'download';
  }
}

async function resolveResourceFallback(url, signal) {
  if (url.pathname !== '/mod/resource/view.php') return null;
  const page = await readPage(url.href, { signal });
  const files = [
    ...new Set(
      page.links
        .map(link => link.url)
        .filter(link => {
          try {
            const candidate = keatsUrl(link);
            return (
              candidate.pathname.startsWith('/pluginfile.php/') &&
              candidate.pathname.includes('/mod_resource/')
            );
          } catch {
            return false;
          }
        }),
    ),
  ];
  if (files.length === 1) return files[0];
  if (files.length > 1) {
    throw new Error('This resource contains multiple files. Use read_page and select a specific file link.');
  }
  return null;
}

async function streamToFile(body, destination, { signal } = {}) {
  let size = 0;
  const idleController = new AbortController();
  let idleTimer;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => idleController.abort(new DOMException('Download stream stalled.', 'TimeoutError')),
      streamIdleTimeoutMs,
    );
    idleTimer.unref?.();
  };
  const combinedSignal = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal;

  async function* limitBytes(stream) {
    resetIdleTimer();
    for await (const chunk of stream) {
      resetIdleTimer();
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error('File exceeds the 1 GiB download limit.');
      yield chunk;
    }
  }

  try {
    await pipeline(
      Readable.fromWeb(body),
      limitBytes,
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal: combinedSignal },
    );
    return size;
  } catch (error) {
    await fs.rm(destination, { force: true }).catch(() => {});
    if (idleController.signal.aborted && !signal?.aborted) throw idleController.signal.reason;
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }
}

export async function downloadFile(value, { signal, transcribe = false } = {}) {
  const url = readOnlyKeatsUrl(value);
  const video =
    url.pathname === '/mod/kalvidres/view.php' ? await resolveKaltura(url.href, { signal }) : null;
  const response = video?.response || (await requestFile(url, { signal }));
  if (!response) {
    const fallback = await resolveResourceFallback(url, signal);
    if (fallback) return downloadFile(fallback, { signal, transcribe });
    throw new Error(
      'This link returned a web page, not a file. It may require sign-in or point to an external video service.',
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Download failed (HTTP ${response.status}). Sign in again if your session has expired.`);
  }
  if (!response.body) {
    throw new Error('Download returned an empty response body.');
  }
  const type = response.headers.get('content-type') || '';
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) {
    await response.body.cancel();
    throw new Error('File exceeds the 1 GiB download limit.');
  }
  let name;
  let destination;
  try {
    const effectiveUrl = response.url ? new URL(response.url) : url;
    name = resolveFilename(response, effectiveUrl, video);
    await fs.mkdir(downloads, { recursive: true, mode: 0o700 });
    destination = path.join(downloads, `${randomUUID()}-${name}`);
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
  const size = await streamToFile(response.body, destination, { signal });
  await persistSession();

  const videoFile = Boolean(video || isVideo(type, name));
  let transcript;
  if (videoFile && !transcribe) {
    transcript = { skipped: true };
  } else if (videoFile) {
    try {
      transcript = { path: await transcribeVideo(destination, { signal }) };
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      transcript = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return {
    path: destination,
    bytes: size,
    contentType: type,
    ...(transcript ? { transcript } : {}),
  };
}
