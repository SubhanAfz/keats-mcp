import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

test('temporary HTTPS sharing is optional and issued links expire after five minutes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keats-share-test-'));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const previousDownloadDir = process.env.KEATS_DOWNLOAD_DIR;
  const previousPublicUrl = process.env.KEATS_PUBLIC_URL;
  process.env.KEATS_DOWNLOAD_DIR = dir;
  const child = spawn(process.execPath, ['src/share-server.js'], { env: { ...process.env, KEATS_SHARE_HOST: '127.0.0.1', KEATS_SHARE_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    const { createDownloadResult } = await import('../src/download-result.js');
    const { readSharedResource } = await import('../src/shares.js');
    const name = '12345678-1234-4234-8234-123456789abc-lecture.pdf';
    const file = { path: path.join(dir, name), contentType: 'application/pdf', bytes: 8 };
    await writeFile(file.path, 'test pdf');
    const localOrigin = `http://127.0.0.1:${port}`;

    process.env.KEATS_PUBLIC_URL = 'https://downloads.example.com';
    const before = Date.now();
    const shared = JSON.parse((await createDownloadResult(file)).content[0].text).download;
    const expiresAt = Date.parse(shared.expiresAt);
    assert.ok(expiresAt >= before + 300_000 && expiresAt <= Date.now() + 300_000);
    const publicUrl = new URL(shared.url);
    assert.equal(publicUrl.origin, 'https://downloads.example.com');
    const id = path.posix.basename(publicUrl.pathname);
    const url = `${localOrigin}${publicUrl.pathname}`;

    for (const setting of [undefined, '', ' \t ']) {
      if (setting === undefined) delete process.env.KEATS_PUBLIC_URL;
      else process.env.KEATS_PUBLIC_URL = setting;
      const { content } = await createDownloadResult(file);
      const result = JSON.parse(content[0].text);
      assert.equal(result.download.url, undefined);
      assert.equal(await readFile(result.path, 'utf8'), 'test pdf');
      assert.equal(content[1].uri, result.download.resourceUri);
      assert.match(content[1].uri, /^keats:\/\/download\//);
      const resourceId = path.posix.basename(new URL(content[1].uri).pathname);
      assert.deepEqual(await readSharedResource(resourceId), { mimeType: 'application/pdf', blob: Buffer.from('test pdf').toString('base64') });
      const resourceUrl = `${localOrigin}/download/${resourceId}`;
      assert.equal((await fetch(resourceUrl)).status, 404);
      assert.equal((await fetch(resourceUrl, { method: 'HEAD' })).status, 404);
    }

    const recordPath = path.join(dir, '.shares', `${id}.json`);
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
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
    assert.equal((await fetch(`${localOrigin}/download/invalid`)).status, 404);

    const legacyRecord = { name, expiresAt, resourceAllowed: true, contentType: file.contentType };
    await writeFile(recordPath, JSON.stringify(legacyRecord));
    const legacy = await fetch(url);
    assert.equal(legacy.status, 200);
    assert.equal(await legacy.text(), 'test pdf');
    await writeFile(recordPath, JSON.stringify({ ...legacyRecord, expiresAt: Date.now() - 1 }));
    assert.equal((await fetch(url)).status, 404);
  } finally {
    child.kill();
    await once(child, 'exit').catch(() => {});
    if (previousDownloadDir === undefined) delete process.env.KEATS_DOWNLOAD_DIR;
    else process.env.KEATS_DOWNLOAD_DIR = previousDownloadDir;
    if (previousPublicUrl === undefined) delete process.env.KEATS_PUBLIC_URL;
    else process.env.KEATS_PUBLIC_URL = previousPublicUrl;
    await rm(dir, { recursive: true, force: true });
  }
});
