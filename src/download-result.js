import fs from 'node:fs/promises';
import path from 'node:path';
import { createShare, normalizeMimeType, resourceLimit, stripUuidPrefix } from './shares.js';

export async function createDownloadResult(file) {
  const isVideo = Boolean(file.transcript);
  const download = await createShare(file, {
    allowResource: !isVideo && file.bytes <= resourceLimit,
  });
  let transcript = file.transcript;
  let resource = download?.resourceUri ? { file, share: download } : null;
  if (transcript?.path) {
    const stat = await fs.stat(transcript.path);
    const transcriptFile = {
      path: transcript.path,
      bytes: stat.size,
      contentType: 'text/plain; charset=utf-8',
    };
    const transcriptShare = await createShare(transcriptFile, {
      allowResource: stat.size <= resourceLimit,
    });
    if (transcriptShare?.resourceUri) {
      resource = { file: transcriptFile, share: transcriptShare };
    }
    transcript = transcriptShare ? { ...transcript, download: transcriptShare } : transcript;
  }
  const payload = {
    ...file,
    ...(transcript ? { transcript } : {}),
    ...(download ? { download } : {}),
  };
  const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
  if (resource) {
    content.push({
      type: 'resource_link',
      uri: resource.share.resourceUri,
      name: stripUuidPrefix(path.basename(resource.file.path)),
      mimeType: normalizeMimeType(resource.file.contentType),
      size: resource.file.bytes,
    });
  }
  return { content };
}
