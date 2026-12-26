import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { withTempDir } from './helpers.js';

test('video and transcript have separate HTTPS links, omit oversized resources, and skip dead shares', async () => {
  await withTempDir('keats-result-test-', async dir => {
    process.env.KEATS_DOWNLOAD_DIR = dir;
    process.env.KEATS_PUBLIC_URL = 'https://example.com/';
    const { createDownloadResult } = await import('../src/download-result.js');
    const { readSharedResource, resourceLimit } = await import('../src/shares.js');
    try {
      const video = path.join(dir, 'lecture.mp4');
      const transcript = `${video}.transcript.txt`;
      await writeFile(video, 'video bytes');
      await writeFile(transcript, 'lecture text');
      const result = await createDownloadResult({
        path: video,
        bytes: 11,
        contentType: 'video/mp4',
        transcript: { path: transcript },
      });
      const body = JSON.parse(result.content[0].text);
      assert.equal(result.content[0].text, JSON.stringify(body));
      assert.match(body.download.url, /^https:\/\/example\.com\/download\//);
      assert.match(body.transcript.download.url, /^https:\/\/example\.com\/download\//);
      assert.notEqual(body.download.url, body.transcript.download.url);
      assert.equal(body.download.resourceUri, undefined);
      assert.equal(result.content[1].uri, body.transcript.download.resourceUri);
      assert.deepEqual(await readSharedResource(result.content[1].uri.split('/').pop()), {
        mimeType: 'text/plain',
        text: 'lecture text',
      });
      await assert.rejects(readSharedResource(body.download.url.split('/').pop()), /unavailable/);

      const failed = await createDownloadResult({
        path: video,
        bytes: 11,
        contentType: 'video/mp4',
        transcript: { error: 'failed' },
      });
      assert.equal(failed.content.length, 1);
      assert.equal(JSON.parse(failed.content[0].text).transcript.error, 'failed');

      const document = path.join(dir, 'notes.pdf');
      await writeFile(document, 'pdf');
      const ordinary = await createDownloadResult({ path: document, bytes: 3, contentType: '' });
      assert.equal(ordinary.content[1].mimeType, 'application/octet-stream');

      // Oversized file should not advertise an unreadable resourceUri
      const big = await createDownloadResult({
        path: document,
        bytes: resourceLimit + 1,
        contentType: 'application/pdf',
      });
      const bigBody = JSON.parse(big.content[0].text);
      assert.equal(bigBody.download.resourceUri, undefined);
      assert.equal(big.content.length, 1);

      // Video without KEATS_PUBLIC_URL should not write a dead share file
      delete process.env.KEATS_PUBLIC_URL;
      const beforeShares = (await readdir(path.join(dir, '.shares'))).length;
      for (const transcript of [{ error: 'no key' }, { skipped: true }]) {
        const localVideo = await createDownloadResult({
          path: video,
          bytes: 11,
          contentType: 'video/mp4',
          transcript,
        });
        assert.equal(localVideo.content.length, 1);
        assert.equal(JSON.parse(localVideo.content[0].text).download, undefined);
      }
      assert.equal((await readdir(path.join(dir, '.shares'))).length, beforeShares);
    } finally {
      delete process.env.KEATS_DOWNLOAD_DIR;
      delete process.env.KEATS_PUBLIC_URL;
    }
  });
});
