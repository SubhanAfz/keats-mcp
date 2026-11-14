import fs from 'node:fs/promises';
import path from 'node:path';
import { createShare, resourceLimit } from './shares.js';

export async function createDownloadResult(file) {
  const isVideo = !!file.transcript;
  const download = await createShare(file, undefined, { allowResource: !isVideo });
  let transcript = file.transcript;
  let resourceFile = isVideo ? null : file;
  let resourceShare = isVideo ? null : download;
  if (transcript?.path) {
    const stat = await fs.stat(transcript.path);
    resourceFile = { path: transcript.path, bytes: stat.size, contentType: 'text/plain; charset=utf-8' };
    resourceShare = await createShare(resourceFile);
    transcript = { ...transcript, download: resourceShare };
  }
  const content = [{ type: 'text', text: JSON.stringify({ ...file, ...(transcript ? { transcript } : {}), download }, null, 2) }];
  if (resourceFile && resourceFile.bytes <= resourceLimit) {
    content.push({ type: 'resource_link', uri: resourceShare.resourceUri, name: path.basename(resourceFile.path).replace(/^[0-9a-f-]{36}-/i, ''), mimeType: resourceFile.contentType.split(';')[0], size: resourceFile.bytes });
  }
  return { content };
}
