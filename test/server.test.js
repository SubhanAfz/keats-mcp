import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { keatsUrl } from '../src/config.js';

test('URL validation restricts requests to KEATS', () => {
  assert.equal(keatsUrl('/my/').href, 'https://keats.kcl.ac.uk/my/');
  for (const url of ['https://evil.example/', 'https://keats.kcl.ac.uk.evil.example/', 'https://user@keats.kcl.ac.uk/']) assert.throws(() => keatsUrl(url));
});
test('MCP server exposes tools and rejects external downloads without opening a browser', async () => {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'] }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['course', 'deadlines', 'download_file', 'list_courses', 'read_page']);
    const response = await client.callTool({ name: 'download_file', arguments: { url: 'https://example.com/file' } });
    assert.equal(response.isError, true);
  } finally { await client.close(); }
});

test('session storage persists a cookie securely and refuses missing sessions', async () => {
  const { mkdtemp, readFile, stat, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { saveSession } = await import('../src/session.js');
  const dir = await mkdtemp(join(tmpdir(), 'keats-session-test-'));
  try {
    const file = join(dir, 'session.json');
    const cookie = { name: 'MoodleSession', value: 'test' };
    await saveSession({ cookies: async () => [cookie] }, 'https://keats.kcl.ac.uk', file);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [cookie]);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(saveSession({ cookies: async () => [] }, 'https://keats.kcl.ac.uk', file));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [cookie]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('authenticated HTTP requests do not forward cookies to other origins', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'keats-http-test-'));
  try {
    await mkdir(join(dir, 'profile'));
    await writeFile(join(dir, 'profile', 'keats-session.json'), JSON.stringify([{name: 'MoodleSession', value: 'test', domain: 'keats.kcl.ac.uk', path: '/', expires: -1, secure: true}]));
    const script = `import { requestKeats } from './src/http.js';
      let calls = 0;
      globalThis.fetch = async () => { calls++; return new Response(null, {status: 302, headers: {location: 'https://evil.example/'}}); };
      try { await requestKeats('/my/'); process.exit(1); } catch { if (calls !== 1) process.exit(2); }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, KEATS_PROFILE: join(dir, 'profile') }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Kaltura player extraction and media host restrictions', async () => {
  const { extractPlayer, trustedVideoUrl, selectVideoSource } = await import('../src/kaltura.js');
  const html = 'var config = {"provider":{"partnerId":123,"ks":"test-session"}}; if(window.KMS_GLOBAL) {} kalturaPlayer.loadMedia({entryId:"1_video"});';
  assert.deepEqual(extractPlayer(html), { entryId: '1_video', partnerId: '123', ks: 'test-session' });
  assert.throws(() => extractPlayer('no player'));
  assert.equal(trustedVideoUrl('https://cfvod.kaltura.com/video').hostname, 'cfvod.kaltura.com');
  for (const url of ['https://kaltura.com.evil.example/video', 'http://cfvod.kaltura.com/video', 'https://user@kaltura.com/video']) assert.throws(() => trustedVideoUrl(url));
  assert.equal(selectVideoSource([{ format: 'url', url: 'a', drm: [] }]).url, 'a');
  assert.equal(selectVideoSource([{ format: 'url', url: 'a', drm: [{ scheme: 'widevine' }] }]), undefined);
});

test('MCP resource reads shared bytes and rejects expired resources', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'keats-resource-test-'));
  const id = '12345678-1234-4234-8234-123456789abc';
  const uri = `keats://download/${id}`;
  await mkdir(join(dir, '.shares'));
  await writeFile(join(dir, 'lecture.pdf'), 'test pdf');
  const record = join(dir, '.shares', `${id}.json`);
  await writeFile(record, JSON.stringify({ name: 'lecture.pdf', contentType: 'application/pdf', expiresAt: Date.now() + 60000 }));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, KEATS_DOWNLOAD_DIR: dir } }));
    const response = await client.readResource({ uri });
    assert.equal(response.contents[0].mimeType, 'application/pdf');
    assert.equal(Buffer.from(response.contents[0].blob, 'base64').toString(), 'test pdf');
    await writeFile(record, JSON.stringify({ name: 'lecture.pdf', expiresAt: Date.now() - 1 }));
    await assert.rejects(client.readResource({ uri }));
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
});
