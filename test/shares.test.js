import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

test('temporary links serve only the shared file until expiry', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keats-share-test-'));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['src/share-server.js'], { env: { ...process.env, KEATS_DOWNLOAD_DIR: dir, KEATS_SHARE_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    const id = '12345678-1234-4234-8234-123456789abc';
    const name = '12345678-1234-4234-8234-123456789abc-lecture.pdf';
    await writeFile(path.join(dir, name), 'test pdf');
    await mkdir(path.join(dir, '.shares'), { recursive: true });
    const recordPath = path.join(dir, '.shares', `${id}.json`);
    await writeFile(recordPath, JSON.stringify({ name, expiresAt: Date.now() + 60000 }));
    const url = `http://127.0.0.1:${port}/download/${id}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'test pdf');
    const withTracking = await fetch(`${url}?utm_source=chatgpt.com`);
    assert.equal(withTracking.status, 200);
    assert.equal(await withTracking.text(), 'test pdf');
    assert.match(response.headers.get('content-disposition'), /lecture.pdf/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await writeFile(recordPath, JSON.stringify({ name, expiresAt: Date.now() - 1 }));
    assert.equal((await fetch(url)).status, 404);
    await writeFile(recordPath, JSON.stringify({ name: '../secret', expiresAt: Date.now() + 60000 }));
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/download/invalid`)).status, 404);
  } finally {
    child.kill();
    await once(child, 'exit').catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
