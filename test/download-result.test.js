import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('video and transcript have separate HTTPS links and only transcript has an MCP resource', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keats-result-test-'));
  process.env.KEATS_DOWNLOAD_DIR = dir;
  process.env.KEATS_PUBLIC_URL = 'https://example.com/';
  const { createDownloadResult } = await import('../src/download-result.js');
  const { readSharedResource } = await import('../src/shares.js');
  try {
    const video = path.join(dir, 'lecture.mp4');
    const transcript = `${video}.transcript.txt`;
    await writeFile(video, 'video bytes');
    await writeFile(transcript, 'lecture text');
    const result = await createDownloadResult({ path: video, bytes: 11, contentType: 'video/mp4', transcript: { path: transcript } });
    const body = JSON.parse(result.content[0].text);
    assert.match(body.download.url, /^https:\/\/example\.com\/download\//);
    assert.match(body.transcript.download.url, /^https:\/\/example\.com\/download\//);
    assert.notEqual(body.download.url, body.transcript.download.url);
    assert.equal(body.download.resourceUri, undefined);
    assert.equal(result.content[1].uri, body.transcript.download.resourceUri);
    assert.deepEqual(await readSharedResource(result.content[1].uri.split('/').pop()), { mimeType: 'text/plain', text: 'lecture text' });
    await assert.rejects(readSharedResource(body.download.url.split('/').pop()), /unavailable/);
    const failed = await createDownloadResult({ path: video, bytes: 11, contentType: 'video/mp4', transcript: { error: 'failed' } });
    assert.equal(failed.content.length, 1);
    assert.equal(JSON.parse(failed.content[0].text).transcript.error, 'failed');
    const document = path.join(dir, 'notes.pdf');
    await writeFile(document, 'pdf');
    const ordinary = await createDownloadResult({ path: document, bytes: 3, contentType: 'application/pdf' });
    assert.equal(ordinary.content[1].mimeType, 'application/pdf');
  } finally {
    delete process.env.KEATS_DOWNLOAD_DIR;
    delete process.env.KEATS_PUBLIC_URL;
    await rm(dir, { recursive: true, force: true });
  }
});
