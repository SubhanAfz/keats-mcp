import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { keatsUrl } from '../src/config.js';
import { authenticatorCode } from '../src/credentials.js';

test('URL validation restricts requests to KEATS', () => {
  assert.equal(keatsUrl('/my/').href, 'https://keats.kcl.ac.uk/my/');
  for (const url of ['https://evil.example/', 'https://keats.kcl.ac.uk.evil.example/', 'https://user@keats.kcl.ac.uk/']) assert.throws(() => keatsUrl(url));
});
test('MCP server exposes tools and rejects external downloads without opening a browser', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'keats-mcp-test-'));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, KEATS_PROFILE: dir } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['course', 'deadlines', 'download_file', 'list_courses', 'read_page']);
    assert.equal(tools.find(tool => tool.name === 'download_file').inputSchema.properties.transcribe.default, false);
    const response = await client.callTool({ name: 'download_file', arguments: { url: 'https://example.com/file' } });
    assert.equal(response.isError, true);
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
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
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(saveSession({ cookies: async () => [] }, 'https://keats.kcl.ac.uk', file));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [cookie]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('keep-alive uses the configured KEATS page and interval and can be disabled', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'keats-keep-alive-test-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { readFile, writeFile } from 'node:fs/promises';
      import { keepAliveConfig, origin, sessionFile } from './src/config.js';
      import { startSessionRefresh } from './src/http.js';

      const cookie = { name: 'MoodleSession', value: 'old', domain: 'keats.kcl.ac.uk', path: '/', secure: true };
      await writeFile(sessionFile, JSON.stringify([cookie]));
      assert.deepEqual(keepAliveConfig(), { url: new URL('/my/', origin), intervalMs: 900000 });

      let tick;
      globalThis.setInterval = (callback, delay) => {
        assert.equal(delay, 300000);
        tick = callback;
        return { unref() {} };
      };
      const requests = [];
      globalThis.fetch = async (url, { headers }) => {
        requests.push([url.href, headers.cookie]);
        const response = new Response('<title>Calendar</title>', {
          headers: { 'content-type': 'text/html', 'set-cookie': 'MoodleSession=new; Path=/; Secure' }
        });
        Object.defineProperty(response, 'url', { value: url.href });
        return response;
      };

      process.env.KEATS_KEEP_ALIVE_INTERVAL_SECONDS = '0';
      await startSessionRefresh();
      assert.equal(tick, undefined);
      assert.deepEqual(requests, []);

      process.env.KEATS_KEEP_ALIVE_INTERVAL_SECONDS = '2147484';
      await assert.rejects(startSessionRefresh(), /KEATS_KEEP_ALIVE_INTERVAL_SECONDS/);
      process.env.KEATS_KEEP_ALIVE_INTERVAL_SECONDS = '300';
      process.env.KEATS_KEEP_ALIVE_URL = 'https://example.invalid/';
      await assert.rejects(startSessionRefresh(), /KEATS_KEEP_ALIVE_URL/);

      const page = '/calendar/view.php?view=upcoming';
      process.env.KEATS_KEEP_ALIVE_URL = page;
      await startSessionRefresh();
      assert.deepEqual(requests, [[origin + page, 'MoodleSession=old']]);
      assert.equal(JSON.parse(await readFile(sessionFile, 'utf8'))[0].value, 'new');
      await tick();
      assert.deepEqual(requests[1], [origin + page, 'MoodleSession=new']);
    `;
    const env = { ...process.env, KEATS_PROFILE: dir, KEATS_KEEP_ALIVE_URL: '', KEATS_KEEP_ALIVE_INTERVAL_SECONDS: '' };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('authenticator codes match the six-digit form of the RFC 6238 SHA-1 vectors', () => {
  const setupKey = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(authenticatorCode(setupKey, 59000), '287082');
  assert.equal(authenticatorCode(setupKey, 1111111109000), '081804');
  assert.equal(authenticatorCode(setupKey, 1111111111000), '050471');
  assert.throws(() => authenticatorCode('123456', 59000), /Base32/);
});

test('a signed-out download and a stale course session key share an automatic sign-in', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'keats-auto-login-test-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { readFile, writeFile } from 'node:fs/promises';
      import { chromium } from 'playwright';
      import { origin, sessionFile } from './src/config.js';
      import { saveCredentials } from './src/credentials.js';
      import { listCourses } from './src/http.js';
      import { downloadFile } from './src/download.js';

      const cookie = value => ({ name: 'MoodleSession', value, domain: 'keats.kcl.ac.uk', path: '/', secure: true });
      await writeFile(sessionFile, JSON.stringify([cookie('expired')]));
      await saveCredentials({ email: 'test@example.invalid', password: 'test', totpSecret: '' });
      let signIns = 0;
      chromium.launch = async () => {
        signIns++;
        return { close: async () => {}, newContext: async () => ({
          route: async () => {}, cookies: async () => [cookie('fresh')], newPage: async () => ({
            goto: async () => ({ ok: () => true }), url: () => origin + '/my/', title: async () => 'Dashboard',
            locator: () => ({ filter: () => ({ count: async () => 0 }) })
          })
        }) };
      };
      const sessionKeys = [];
      let firstPost;
      const reachedPost = new Promise(resolve => { firstPost = resolve; });
      globalThis.fetch = async (url, { headers }) => {
        const expired = headers.cookie === 'MoodleSession=expired';
        const respond = (body, headers) => {
          const response = new Response(body, { headers });
          Object.defineProperty(response, 'url', { value: url.href });
          return response;
        };
        if (url.pathname === '/pluginfile.php/test.pdf') {
          if (expired) {
            await reachedPost;
            return respond('<a href="/login/index.php">Log in</a>', { 'content-type': 'text/html' });
          }
          return respond('PDF', { 'content-type': 'application/pdf' });
        }
        if (url.pathname === '/my/courses.php') {
          return respond('<main>{"sesskey":"' + (expired ? 'old-key' : 'new-key') + '"}</main>', { 'content-type': 'text/html' });
        }
        sessionKeys.push(url.searchParams.get('sesskey'));
        if (expired) firstPost();
        return Response.json(expired ? [{ error: true, exception: { errorcode: 'invalidsesskey' } }] : [{ data: { courses: [] } }]);
      };
      const [courses, file] = await Promise.all([listCourses(), downloadFile('/pluginfile.php/test.pdf')]);
      assert.deepEqual(courses.courses, []);
      assert.equal(await readFile(file.path, 'utf8'), 'PDF');
      assert.equal(signIns, 1);
      assert.deepEqual(sessionKeys, ['old-key', 'new-key']);
      assert.equal(JSON.parse(await readFile(sessionFile, 'utf8'))[0].value, 'fresh');

      for (const length of [undefined, String(2 ** 31)]) {
        const headers = { 'content-type': 'text/html' };
        if (length) headers['content-length'] = length;
        const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
        let pulls = 0;
        let cancelled = false;
        globalThis.fetch = async () => new Response(new ReadableStream({
          pull(controller) {
            if (++pulls > 16) controller.close();
            else controller.enqueue(chunk);
          },
          cancel() { cancelled = true; }
        }), { headers });
        await assert.rejects(downloadFile('/pluginfile.php/large.html'), /returned a web page/);
        assert.equal(cancelled, true);
        assert.ok(pulls <= 5);
      }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, KEATS_PROFILE: dir, KEATS_DOWNLOAD_DIR: dir, KEATS_AUTO_LOGIN: '1' }, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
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
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, KEATS_PROFILE: dir, KEATS_DOWNLOAD_DIR: dir } }));
    const response = await client.readResource({ uri });
    assert.equal(response.contents[0].mimeType, 'application/pdf');
    assert.equal(Buffer.from(response.contents[0].blob, 'base64').toString(), 'test pdf');
    await writeFile(record, JSON.stringify({ name: 'lecture.pdf', expiresAt: Date.now() - 1 }));
    await assert.rejects(client.readResource({ uri }));
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
});
