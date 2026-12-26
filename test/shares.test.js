import assert from 'node:assert/strict';
import { open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { startShareServer, withTempDir } from './helpers.js';

test('temporary HTTPS links require a configured origin and serve only the shared file until expiry', async t => {
  await withTempDir('keats-share-test-', async dir => {
    process.env.KEATS_DOWNLOAD_DIR = dir;
    const server = await startShareServer(dir);
    try {
      const { createShare, readSharedResource } = await import('../src/shares.js');
      const name = '12345678-1234-4234-8234-123456789abc-lecture.pdf';
      const file = { path: path.join(dir, name), contentType: 'application/pdf' };
      await writeFile(file.path, 'test pdf');
      const mcpOnly = await createShare(file, { baseUrl: '' });
      const mcpId = mcpOnly.resourceUri.split('/').pop();
      assert.equal(mcpOnly.url, undefined);
      assert.deepEqual(await readSharedResource(mcpId), {
        mimeType: 'application/pdf',
        blob: Buffer.from('test pdf').toString('base64'),
      });
      const mcpOnlyUrl = `${server.origin}/download/${mcpId}`;
      assert.equal((await fetch(mcpOnlyUrl)).status, 404);
      assert.equal((await fetch(mcpOnlyUrl, { method: 'HEAD' })).status, 404);

      const shared = await createShare(file, { baseUrl: 'https://example.com' });
      const id = shared.url.split('/').pop();
      const recordPath = path.join(dir, '.shares', `${id}.json`);
      const record = JSON.parse(await readFile(recordPath, 'utf8'));
      const url = `${server.origin}/download/${id}`;
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), 'test pdf');
      const withTracking = await fetch(`${url}?utm_source=chatgpt.com`);
      assert.equal(withTracking.status, 200);
      assert.equal(await withTracking.text(), 'test pdf');
      assert.match(response.headers.get('content-disposition'), /lecture.pdf/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      await writeFile(recordPath, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }));
      assert.equal((await fetch(url)).status, 404);
      await writeFile(recordPath, JSON.stringify({ ...record, name: '../secret' }));
      assert.equal((await fetch(url)).status, 404);
      await writeFile(recordPath, JSON.stringify({ name, expiresAt: record.expiresAt }));
      assert.equal((await fetch(url)).status, 404);
      assert.equal((await fetch(`${server.origin}/download/invalid`)).status, 404);

      await t.test('reads a stable attachment in one pass plus an EOF check', async t => {
        const data = Buffer.alloc(1024 * 1024, 42);
        await writeFile(file.path, data);
        const handle = await open(file.path);
        const prototype = Object.getPrototypeOf(handle);
        await handle.close();
        const read = t.mock.method(prototype, 'read');
        const result = await readSharedResource(mcpId);
        assert.equal(read.mock.callCount(), 2);
        assert.deepEqual(Buffer.from(result.blob, 'base64'), data);
      });
    } finally {
      await server.stop();
      delete process.env.KEATS_DOWNLOAD_DIR;
    }
  });
});
