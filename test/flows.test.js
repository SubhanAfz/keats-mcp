import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanEnv, repoRoot, runModuleScript, startShareServer, withTempDir } from './helpers.js';

test('readPage normalizes HTML, strips sesskey/logout links, preserves cookies, and tolerates save errors', async () => {
  await withTempDir('keats-flow-http-', dir => {
    const script = `
      import assert from 'node:assert/strict';
      import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
      import { CookieJar } from 'tough-cookie';
      import { keatsUrl, sessionFile } from './src/config.js';
      import { fetchWithHeaderTimeout, readPage, readTextWithLimit, requestKalturaLaunch, requestWithJar, withSession } from './src/http.js';
      import { SignedOutError } from './src/session.js';

      await writeFile(sessionFile, JSON.stringify([
        { name: 'MoodleSession', value: 's1', domain: 'keats.kcl.ac.uk', path: '/', secure: true, httpOnly: true, sameSite: 'Strict', expires: -1 },
        { name: 'SubPath', value: 'p1', domain: 'keats.kcl.ac.uk', path: '/my/', secure: true, sameSite: 'Strict', expires: -1 },
        { name: 'Foreign', value: 'x', domain: 'evil.example', path: '/', expires: -1 }
      ]));

      const seenCookies = [];
      globalThis.fetch = async (url, opts) => {
        seenCookies.push({ href: url.href, cookie: opts.headers.cookie });
        if (url.pathname === '/redir1') {
          return new Response(null, {
            status: 302,
            headers: { location: '/redir2', 'set-cookie': 'MoodleSession=s2; Path=/; Secure; SameSite=None; Max-Age=3600' }
          });
        }
        if (url.pathname === '/redir2') {
          const html = \`<!doctype html><html><head><title>Week 1</title></head><body>
            <nav><a href="/ignored">Nav</a></nav>
            <main>
              <script>const bad = 1;</script>
              <style>.x{color:red}</style>
              <noscript>nojs</noscript>
              <p>  Hello\t\tWorld  </p>
              <p>\r\n   \r\n  Line   Two  </p>
              <a href="/mod/resource/view.php?id=5&sesskey=secret123">  Slides   PDF </a>
              <a href="/login/logout.php?sesskey=secret123">Log out</a>
              <a href="/aria" aria-label="Aria Link">   \n   </a>
              <a href="javascript:void(0)">JS</a>
              <a href="mailto:test@example.com">Mail</a>
              <a>No href</a>
            </main>
          </body></html>\`;
          const res = new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
          Object.defineProperty(res, 'url', { value: url.href });
          return res;
        }
        if (url.pathname === '/loop') return new Response(null, { status: 302, headers: { location: '/loop' } });
        if (url.pathname === '/no-loc') return new Response(null, { status: 302 });
        if (url.pathname === '/unauth') {
          return new Response('nope', { status: 401, headers: { 'set-cookie': 'MoodleSession=anon; Path=/; Secure' } });
        }
        if (url.pathname === '/pdf') return new Response('%PDF', { headers: { 'content-type': 'application/pdf' } });
        if (url.pathname === '/to-login') {
          return new Response(null, { status: 302, headers: { location: '/login/index.php', 'set-cookie': 'MoodleSession=anon; Path=/; Secure' } });
        }
        if (url.pathname === '/to-logout') {
          return new Response(null, { status: 302, headers: { location: 'https://keats.kcl.ac.uk//login/logout.php' } });
        }
        if (url.pathname === '/post-redir') return new Response(null, { status: 302, headers: { location: '/redir2' } });
        throw new Error('Unexpected fetch: ' + url.href);
      };

      const page = await readPage('/redir1');
      assert.equal(page.title, 'Week 1');
      assert.equal(page.url, 'https://keats.kcl.ac.uk/redir2');
      assert.equal(page.text, 'Hello World\\nLine Two\\nSlides PDF\\nLog out\\nJS\\nMail\\nNo href');
      assert.deepEqual(page.links, [
        { text: 'Slides PDF', url: 'https://keats.kcl.ac.uk/mod/resource/view.php?id=5' },
        { text: 'Aria Link', url: 'https://keats.kcl.ac.uk/aria' }
      ]);
      assert.equal(seenCookies[0].cookie, 'MoodleSession=s1');
      assert.equal(seenCookies[1].cookie, 'MoodleSession=s2');
      const persisted = JSON.parse(await readFile(sessionFile, 'utf8'));
      assert.equal(persisted.length, 2);
      const moodle = persisted.find(c => c.name === 'MoodleSession');
      const subPath = persisted.find(c => c.name === 'SubPath');
      assert.equal(moodle.value, 's2');
      assert.equal(moodle.sameSite, 'None');
      assert.ok(moodle.expires > Date.now() / 1000 + 3000);
      assert.equal(subPath.path, '/my/');
      assert.equal(subPath.sameSite, 'Strict');

      await assert.rejects(readPage('/loop'), /Too many redirects/);
      await assert.rejects(readPage('/no-loc'), /without a destination/);
      await assert.rejects(readPage('/pdf'), /download_file/);
      await assert.rejects(readPage('/unauth'), SignedOutError);
      await assert.rejects(readPage('/to-login'), SignedOutError);
      await assert.rejects(readPage('/to-logout'), /State-changing or logout/);
      await assert.rejects(withSession(jar => requestWithJar(keatsUrl('/post-redir'), { method: 'POST' }, jar)), SignedOutError);
      // Verify 401 and sign-in redirect did not overwrite MoodleSession with 'anon'
      const pageAfter = await readPage('/redir2');
      assert.equal(pageAfter.title, 'Week 1');
      assert.equal(seenCookies.at(-1).cookie, 'MoodleSession=s2');

      // Verify persistSession failure (sessionFile replaced by a directory) does not fail readPage
      await rm(sessionFile);
      await mkdir(sessionFile);
      const savedDespiteError = await readPage('/redir2');
      assert.equal(savedDespiteError.title, 'Week 1');
      await rm(sessionFile, { recursive: true });

      // Header timeout should not abort a slow body once headers arrive
      globalThis.fetch = async (_url, { signal }) => {
        return new Response(new ReadableStream({
          async start(controller) {
            await new Promise(r => setTimeout(r, 80));
            assert.equal(signal.aborted, false);
            controller.enqueue(new TextEncoder().encode('slow-body'));
            controller.close();
          }
        }));
      };
      const slowRes = await fetchWithHeaderTimeout(new URL('https://keats.kcl.ac.uk/slow'), {}, 30);
      assert.equal(await slowRes.text(), 'slow-body');

      // Body idle timeout should abort stalled responses
      const stalledRes = new Response(new ReadableStream({ start() {} }));
      await assert.rejects(readTextWithLimit(stalledRes, 1024, 30), /timed out/i);

      globalThis.fetch = async (url, opts) => {
        if (url.href === 'https://keats.kcl.ac.uk/k-start') {
          assert.equal(opts.headers?.cookie, undefined);
          return new Response(null, { status: 302, headers: { location: 'https://kaf.keats.kcl.ac.uk/k-step2' } });
        }
        if (url.href === 'https://kaf.keats.kcl.ac.uk/k-step2') {
          assert.equal(opts.method, 'GET');
          return new Response('ok', { status: 200 });
        }
        if (url.href === 'https://keats.kcl.ac.uk/k-307') {
          return new Response(null, { status: 307, headers: { location: 'https://kaf.keats.kcl.ac.uk/target' } });
        }
        if (url.href === 'https://keats.kcl.ac.uk/k-evil') {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
        }
        throw new Error('Unexpected: ' + url.href);
      };
      const kOk = await requestKalturaLaunch('https://keats.kcl.ac.uk/k-start', { method: 'POST', body: 'a=1' }, new CookieJar());
      assert.equal(await kOk.text(), 'ok');
      await assert.rejects(
        requestKalturaLaunch('https://keats.kcl.ac.uk/k-307', { method: 'POST', body: 'a=1' }, new CookieJar()),
        /cross-site form redirect/
      );
      await assert.rejects(requestKalturaLaunch('https://keats.kcl.ac.uk/k-evil', {}, new CookieJar()), /unsupported site/);
    `;
    runModuleScript(script, { KEATS_PROFILE: dir, KEATS_AUTO_LOGIN: 'false' });
  });
});

test('resolveKaltura completes LTI handshake, playback lookup, and MP4 redirects while rejecting bad hosts', async () => {
  await withTempDir('keats-flow-kaltura-', dir => {
    const script = `
      import assert from 'node:assert/strict';
      import { writeFile } from 'node:fs/promises';
      import { sessionFile } from './src/config.js';
      import { resolveKaltura } from './src/kaltura.js';
      import { SignedOutError } from './src/session.js';

      await writeFile(sessionFile, JSON.stringify([
        { name: 'MoodleSession', value: 's1', domain: 'keats.kcl.ac.uk', path: '/', secure: true, expires: -1 }
      ]));

      const htmlRes = (body, finalUrl) => {
        const r = new Response(body, { headers: { 'content-type': 'text/html' } });
        Object.defineProperty(r, 'url', { value: finalUrl });
        return r;
      };

      globalThis.fetch = async (url, opts) => {
        const href = typeof url === 'string' ? url : url.href;
        if (href === 'https://keats.kcl.ac.uk/mod/kalvidres/view.php?id=42') {
          return htmlRes('<iframe src="/mod/kalvidres/lti_launch.php?id=42"></iframe>', href);
        }
        if (href === 'https://keats.kcl.ac.uk/mod/kalvidres/lti_launch.php?id=42') {
          return htmlRes(\`<form method="POST" action="https://kaf.keats.kcl.ac.uk/hosted/index/oidc-init">
            <input name="iss" value="i"><input name="target_link_uri" value="t">
            <input name="login_hint" value="l"><input name="lti_message_hint" value="m">
            <input name="client_id" value="c"><input name="lti_deployment_id" value="d">
          </form>\`, href);
        }
        if (href === 'https://kaf.keats.kcl.ac.uk/hosted/index/oidc-init') {
          assert.equal(opts.method, 'POST');
          return htmlRes(\`<form method="post" action="/hosted/index/oauth2-launch">
            <input name="id_token" value="tok"><input name="state" value="st">
          </form>\`, href);
        }
        if (href === 'https://kaf.keats.kcl.ac.uk/hosted/index/oauth2-launch') {
          return htmlRes('<script>window.location.href = "/browseandembed/index/media-redirect/entry/1_abc";</script>', href);
        }
        if (href === 'https://kaf.keats.kcl.ac.uk/browseandembed/index/media-redirect/entry/1_abc') {
          return htmlRes('<script>var config = {"provider":{"partnerId":98765,"ks":"ks-token"}}; if (window.KMS_GLOBAL) {} kalturaPlayer.loadMedia({ entryId: "1_abc" });</script>', href);
        }
        if (href === 'https://www.kaltura.com/api_v3/service/baseentry/action/getPlaybackContext') {
          return Response.json({
            objectType: 'KalturaPlaybackContext',
            sources: [
              { format: 'url', url: 'https://cdnapisec.kaltura.com/drm.mp4', drm: [{ scheme: 'widevine' }] },
              { format: 'url', url: 'https://cdnapisec.kaltura.com/play/1_abc.mp4', drm: [] }
            ]
          });
        }
        if (href === 'https://cdnapisec.kaltura.com/play/1_abc.mp4') {
          return new Response(null, { status: 302, headers: { location: 'https://cfvod.kaltura.com/final.mp4' } });
        }
        if (href === 'https://cfvod.kaltura.com/final.mp4') {
          return new Response('MP4DATA', { headers: { 'content-type': 'video/mp4' } });
        }
        throw new Error('Unexpected fetch: ' + href);
      };

      const resolved = await resolveKaltura('/mod/kalvidres/view.php?id=42');
      assert.equal(resolved.filename, 'kaltura-1_abc.mp4');
      assert.equal(await resolved.response.text(), 'MP4DATA');
      await assert.rejects(resolveKaltura('/mod/resource/view.php?id=1'), /not a supported KEATS Kaltura/);

      globalThis.fetch = async (url) => {
        const href = typeof url === 'string' ? url : url.href;
        if (href.includes('view.php?id=99')) return htmlRes('<title>Log in to KEATS</title>', href);
        if (href.includes('view.php')) return htmlRes('<iframe src="/mod/kalvidres/lti_launch.php?id=1"></iframe>', href);
        return htmlRes('<form method="POST" action="https://evil.example/hosted/index/oidc-init"></form>', href);
      };
      await assert.rejects(resolveKaltura('/mod/kalvidres/view.php?id=99'), SignedOutError);
      await assert.rejects(resolveKaltura('/mod/kalvidres/view.php?id=1'), /unexpected form/);
    `;
    runModuleScript(script, { KEATS_PROFILE: dir, KEATS_AUTO_LOGIN: '0' });
  });
});

test('downloadFile sanitizes filenames, prioritizes filename*, uses final URL, and cleans up stream failures', async () => {
  await withTempDir('keats-flow-download-', dir => {
    const script = `
      import assert from 'node:assert/strict';
      import { readdir, readFile, writeFile } from 'node:fs/promises';
      import path from 'node:path';
      import { downloads, sessionFile } from './src/config.js';
      import { downloadFile } from './src/download.js';

      await writeFile(sessionFile, JSON.stringify([
        { name: 'MoodleSession', value: 's1', domain: 'keats.kcl.ac.uk', path: '/', secure: true, expires: -1 }
      ]));

      globalThis.fetch = async (url) => {
        const htmlRes = body => {
          const r = new Response(body, { headers: { 'content-type': 'text/html' } });
          Object.defineProperty(r, 'url', { value: url.href });
          return r;
        };
        if (url.pathname === '/mod/resource/view.php' && url.search === '?id=10') {
          return htmlRes('<main><a href="/pluginfile.php/1/mod_resource/content/1/file.pdf">PDF</a></main>');
        }
        if (url.pathname === '/pluginfile.php/1/mod_resource/content/1/file.pdf') {
          return new Response('PDF-BODY', {
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': "attachment; filename=\\"fallback.pdf\\"; filename*=UTF-8''bad%00%01%3C%3E%3Aname%20(1).pdf"
            }
          });
        }
        if (url.pathname === '/mod/resource/view.php' && url.search === '?id=12') {
          return new Response(null, { status: 302, headers: { location: '/pluginfile.php/1/redirected-video.mp4' } });
        }
        if (url.pathname === '/pluginfile.php/1/redirected-video.mp4') {
          const r = new Response('MP4', { headers: { 'content-type': 'application/octet-stream' } });
          Object.defineProperty(r, 'url', { value: url.href });
          return r;
        }
        if (url.pathname === '/mod/resource/view.php' && url.search === '?id=11') {
          return htmlRes('<main><a href="/pluginfile.php/1/mod_resource/a.pdf">A</a><a href="/pluginfile.php/1/mod_resource/b.pdf">B</a></main>');
        }
        if (url.pathname === '/pluginfile.php/dots') {
          return new Response('DOTS', {
            headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="..."' }
          });
        }
        if (url.pathname === '/pluginfile.php/trailing') {
          return new Response('TRIM', {
            headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="notes. . ."' }
          });
        }
        if (url.pathname === '/pluginfile.php/bidi') {
          return new Response('BIDI', {
            headers: { 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''safe%E2%80%AEgpj.exe" }
          });
        }
        if (url.pathname === '/pluginfile.php/long-cjk') {
          const cjk = '漢'.repeat(80) + '.pdf';
          return new Response('CJK', {
            headers: { 'content-type': 'application/pdf', 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(cjk) }
          });
        }
        if (url.pathname === '/pluginfile.php/huge') {
          return new Response('x', { headers: { 'content-type': 'application/octet-stream', 'content-length': String(2 * 1024 * 1024 * 1024) } });
        }
        if (url.pathname === '/mod/resource/view.php' && url.search === '?id=13') {
          return htmlRes('<main><a href="/pluginfile.php/1/mod_resource/content/1/clip.mp4">Video</a></main>');
        }
        if (url.pathname.endsWith('/clip.mp4')) {
          return new Response('FAKE-MP4', { headers: { 'content-type': 'video/mp4' } });
        }
        if (url.pathname === '/pluginfile.php/broken-stream') {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error('network reset'));
            }
          }), { headers: { 'content-type': 'application/octet-stream' } });
        }
        if (url.pathname === '/pluginfile.php/stalled-stream') {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            }
          }), { headers: { 'content-type': 'application/octet-stream' } });
        }
        throw new Error('Unexpected: ' + url.href);
      };

      const pdf = await downloadFile('/mod/resource/view.php?id=10');
      assert.equal(pdf.bytes, 8);
      assert.equal(await readFile(pdf.path, 'utf8'), 'PDF-BODY');
      assert.match(path.basename(pdf.path), /bad_____name \\(1\\)\\.pdf$/);

      // Redirected resource should derive filename & video detection from response.url
      const redirected = await downloadFile('/mod/resource/view.php?id=12');
      assert.match(path.basename(redirected.path), /redirected-video\\.mp4$/);
      assert.deepEqual(redirected.transcript, { skipped: true });

      await assert.rejects(downloadFile('/mod/resource/view.php?id=11'), /multiple files/);

      const dots = await downloadFile('/pluginfile.php/dots');
      assert.match(path.basename(dots.path), /-download$/);

      const trailing = await downloadFile('/pluginfile.php/trailing');
      assert.match(path.basename(trailing.path), /-notes$/);

      const bidi = await downloadFile('/pluginfile.php/bidi');
      assert.match(path.basename(bidi.path), /-safe_gpj\\.exe$/);

      const cjk = await downloadFile('/pluginfile.php/long-cjk');
      const cjkBase = path.basename(cjk.path).replace(/^[0-9a-f-]{36}-/i, '');
      assert.ok(cjkBase.endsWith('.pdf'));
      assert.ok(Buffer.byteLength(cjkBase, 'utf8') <= 180);

      await assert.rejects(downloadFile('/pluginfile.php/huge'), /1 GiB/);

      // Videos default to no transcription even when OPENAI_API_KEY is configured
      process.env.OPENAI_API_KEY = 'test-key';
      for (const options of [undefined, { transcribe: false }]) {
        const vid = await downloadFile('/pluginfile.php/clip.mp4', options);
        assert.equal(vid.bytes, 8);
        assert.deepEqual(vid.transcript, { skipped: true });
      }
      delete process.env.OPENAI_API_KEY;
      const vidTranscribed = await downloadFile('/mod/resource/view.php?id=13', { transcribe: true });
      assert.equal(vidTranscribed.bytes, 8);
      assert.match(vidTranscribed.transcript.error, /OPENAI_API_KEY/);

      const beforeFiles = new Set(await readdir(downloads));
      await assert.rejects(downloadFile('/pluginfile.php/broken-stream'), /network reset/);
      assert.deepEqual([...(await readdir(downloads))], [...beforeFiles]);

      // Aborting a stalled Web ReadableStream download must reject promptly and remove partial file
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(new Error('client cancelled')), 40);
      await assert.rejects(
        downloadFile('/pluginfile.php/stalled-stream', { signal: abortController.signal }),
        /abort|cancel/i
      );
      assert.deepEqual([...(await readdir(downloads))], [...beforeFiles]);
    `;
    runModuleScript(script, {
      KEATS_PROFILE: dir,
      KEATS_DOWNLOAD_DIR: path.join(dir, 'dl'),
      KEATS_AUTO_LOGIN: '0',
    });
  });
});

test('credentials round-trip, Base32 padding, error causes, and login CLI forget flow', async () => {
  await withTempDir('keats-flow-creds-', async dir => {
    const script = `
      import assert from 'node:assert/strict';
      import { writeFile } from 'node:fs/promises';
      import { credentialsFile } from './src/config.js';
      import { authenticatorCode, saveCredentials, loadCredentials, forgetCredentials } from './src/credentials.js';

      assert.equal(await loadCredentials(), undefined);
      const padded = 'JBSW Y3DP EHPK 3PXP ====';
      assert.match(authenticatorCode(padded, 59000), /^\\d{6}$/);

      await saveCredentials({ email: 'student@kcl.ac.uk', password: 'secret', totpSecret: padded });
      assert.deepEqual(await loadCredentials(), { email: 'student@kcl.ac.uk', password: 'secret', totpSecret: padded });

      await writeFile(credentialsFile, '{not json');
      await assert.rejects(
        loadCredentials(),
        err => /Could not read the saved auto-login credentials/.test(err.message) && err.cause instanceof SyntaxError
      );

      await forgetCredentials();
      assert.equal(await loadCredentials(), undefined);
      await assert.rejects(saveCredentials({ email: 'not-an-email', password: 'x', totpSecret: '' }), /email/);
      await assert.rejects(saveCredentials({ email: 'a@b.c', password: '', totpSecret: '' }), /password/);
      await assert.rejects(saveCredentials({ email: 'a@b.c', password: 'x', totpSecret: 'INVALID!1' }), /Base32/);
    `;
    runModuleScript(script, { KEATS_PROFILE: dir });

    const credFile = path.join(dir, 'keats-auto-login.json');
    await fs.writeFile(credFile, '{}');
    const forget = spawnSync(process.execPath, ['src/login.js', '--forget-auto-login'], {
      cwd: repoRoot,
      env: cleanEnv({ KEATS_PROFILE: dir }),
      encoding: 'utf8',
    });
    assert.equal(forget.status, 0, forget.stderr);
    await assert.rejects(fs.access(credFile));

    const bad = spawnSync(process.execPath, ['src/login.js', '--unknown-flag'], {
      cwd: repoRoot,
      env: cleanEnv({ KEATS_PROFILE: dir }),
      encoding: 'utf8',
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Usage:/);
  });
});

test('share server cleans stale records on startup, serves HEAD with RFC 5987 headers, and rejects non-GET/HEAD', async () => {
  await withTempDir('keats-flow-share-', async dir => {
    const shareDir = path.join(dir, '.shares');
    await fs.mkdir(shareDir, { recursive: true });
    const expiredId = '11111111-1111-4111-8111-111111111111';
    const corruptId = '22222222-2222-4222-8222-222222222222';
    const validId = '33333333-3333-4333-8333-333333333333';
    const specialName = "33333333-3333-4333-8333-333333333333-lecture's (1) café.pdf";
    await fs.writeFile(path.join(dir, specialName), 'special bytes');
    await fs.writeFile(
      path.join(shareDir, `${expiredId}.json`),
      JSON.stringify({ name: specialName, expiresAt: Date.now() - 1000, httpAllowed: true }),
    );
    await fs.writeFile(path.join(shareDir, `${corruptId}.json`), '{broken');
    await fs.writeFile(
      path.join(shareDir, `${validId}.json`),
      JSON.stringify({ name: specialName, expiresAt: Date.now() + 60000, httpAllowed: true }),
    );

    const server = await startShareServer(dir);
    try {
      assert.deepEqual(await fs.readdir(shareDir), [`${validId}.json`]);

      const head = await fetch(`${server.origin}/download/${validId}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), '13');
      assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(head.headers.get('referrer-policy'), 'no-referrer');
      assert.match(
        head.headers.get('content-disposition'),
        /filename\*=UTF-8''lecture%27s%20%281%29%20caf%C3%A9\.pdf/,
      );
      assert.equal(await head.text(), '');
      assert.equal((await fetch(`${server.origin}/download/${validId}`, { method: 'POST' })).status, 404);
      assert.equal((await fetch(`${server.origin}/download/${validId}`, { method: 'DELETE' })).status, 404);
    } finally {
      await server.stop();
    }

    const script = `
      import assert from 'node:assert/strict';
      import { writeFile } from 'node:fs/promises';
      import path from 'node:path';
      import { downloads } from './src/config.js';
      import { createShare, isValidShareRecord, readSharedResource, resourceLimit } from './src/shares.js';

      await assert.rejects(readSharedResource('not-a-uuid'), /Invalid resource/);
      await assert.rejects(
        readSharedResource('44444444-4444-4444-8444-444444444444'),
        err => err.message === 'Resource expired or unavailable.'
      );
      for (const badName of ['', '.', '..', '../a']) {
        assert.equal(isValidShareRecord({ name: badName, expiresAt: Date.now() + 60000 }), false);
      }

      const inside = { path: path.join(downloads, 'a.pdf'), contentType: 'application/pdf' };
      await assert.rejects(createShare(inside, { baseUrl: 'http://example.com' }), /HTTPS/);
      await assert.rejects(createShare(inside, { baseUrl: 'https://user@example.com' }), /credentials/);
      await assert.rejects(createShare(inside, { baseUrl: 'https://example.com/?q=1' }), /query/);
      await assert.rejects(
        createShare({ path: path.join(path.dirname(downloads), 'escape.pdf'), contentType: 'application/pdf' }, { baseUrl: 'https://example.com' }),
        /outside/
      );

      const bigPath = path.join(downloads, 'big.bin');
      await writeFile(bigPath, Buffer.alloc(resourceLimit + 1));
      const bigShare = await createShare({ path: bigPath, contentType: 'application/octet-stream' }, { baseUrl: '' });
      await assert.rejects(readSharedResource(bigShare.resourceUri.split('/').pop()), /10 MiB/);
    `;
    runModuleScript(script, { KEATS_DOWNLOAD_DIR: dir });
  });
});

test('autoLogin completes Microsoft sign-in steps and restricts cross-origin and cleartext requests', async () => {
  await withTempDir('keats-flow-autologin-', dir => {
    const script = `
      import assert from 'node:assert/strict';
      import { readFile } from 'node:fs/promises';
      import { chromium } from 'playwright';
      import { origin, microsoftOrigin, sessionFile } from './src/config.js';
      import { autoLogin } from './src/auto-login.js';

      let routeHandler;
      let currentUrl = microsoftOrigin + '/oauth2/authorize';
      let stage = 0;
      const filled = [];
      let resolveReturn;
      const returnPromise = new Promise(r => { resolveReturn = r; });

      function makeLocator(key) {
        const loc = {
          key,
          filter() { return loc; },
          first() { return loc; },
          or(other) { return makeLocator([].concat(key, other.key)); },
          and(other) { return makeLocator(String(key) + '&' + String(other.key)); },
          async isVisible() {
            if (stage === 0 && key === '#i0116') return true;
            if (stage === 1 && key === '#i0118') return true;
            if (stage === 2 && key === '#idTxtBx_SAOTCC_OTC') return true;
            if (stage === 3 && String(key).includes('#idBtn_Back')) return true;
            return false;
          },
          async waitFor() {},
          async fill(val) { filled.push([key, val]); },
          async click() {
            stage++;
            if (stage === 4) {
              currentUrl = origin + '/my/';
              resolveReturn();
            }
          },
          async count() { return 0; }
        };
        return loc;
      }

      chromium.launch = async () => ({
        async close() {},
        async newContext() {
          return {
            async route(_pat, handler) { routeHandler = handler; },
            async cookies() { return [{ name: 'MoodleSession', value: 'auto-fresh', domain: 'keats.kcl.ac.uk', path: '/', secure: true }]; },
            async newPage() {
              return {
                setDefaultTimeout() {},
                async goto() { return { ok: () => true }; },
                url() { return currentUrl; },
                async title() { return 'Dashboard'; },
                locator(sel) { return makeLocator(sel); },
                getByText(t) { return makeLocator(String(t)); },
                getByRole(r) { return makeLocator(r); },
                waitForURL() { return returnPromise; }
              };
            }
          };
        }
      });

      const cookies = await autoLogin({
        email: 'user@kcl.ac.uk',
        password: 'pw',
        totpSecret: 'A'.repeat(16)
      });
      assert.equal(cookies[0].value, 'auto-fresh');
      assert.equal(filled.length, 3);
      assert.equal(filled[0][1], 'user@kcl.ac.uk');
      assert.equal(filled[1][1], 'pw');
      assert.match(filled[2][1], /^\\d{6}$/);
      assert.equal(JSON.parse(await readFile(sessionFile, 'utf8'))[0].value, 'auto-fresh');

      const checkRoute = async (url, isNav, method) => {
        let action;
        await routeHandler({
          request: () => ({ url: () => url, isNavigationRequest: () => isNav, method: () => method }),
          continue: () => { action = 'continue'; },
          abort: () => { action = 'abort'; }
        });
        return action;
      };
      assert.equal(await checkRoute('https://login.microsoftonline.com/x', true, 'POST'), 'continue');
      assert.equal(await checkRoute('https://keats.kcl.ac.uk/my/', true, 'GET'), 'continue');
      assert.equal(await checkRoute('https://aadcdn.msftauth.net/app.js', false, 'GET'), 'continue');
      assert.equal(await checkRoute('http://127.0.0.1:8787/internal', false, 'GET'), 'abort');
      assert.equal(await checkRoute('https://evil.example/phish', true, 'GET'), 'abort');
      assert.equal(await checkRoute('https://evil.example/exfil', false, 'POST'), 'abort');
    `;
    runModuleScript(script, { KEATS_PROFILE: dir });
  });
});

test('MCP server validates tool inputs, advertises download resource template, and handles signed-out calls cleanly', async () => {
  await withTempDir('keats-flow-mcp-', async dir => {
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['src/index.js'],
          cwd: repoRoot,
          env: cleanEnv({ KEATS_PROFILE: dir, KEATS_DOWNLOAD_DIR: dir, KEATS_AUTO_LOGIN: '0' }),
        }),
      );
      const { resourceTemplates } = await client.listResourceTemplates();
      assert.equal(resourceTemplates.length, 1);
      assert.equal(resourceTemplates[0].uriTemplate, 'keats://download/{id}');

      const invalidCourse = await client.callTool({ name: 'course', arguments: { course_id: -5 } });
      assert.equal(invalidCourse.isError, true);

      const courseRes = await client.callTool({ name: 'course', arguments: { course_id: '123' } });
      assert.equal(courseRes.isError, true);
      assert.match(courseRes.content[0].text, /session has expired/i);

      for (const call of [
        { name: 'deadlines', arguments: {} },
        { name: 'list_courses', arguments: {} },
        { name: 'read_page', arguments: { url: 'https://evil.example/' } },
        { name: 'read_page', arguments: { url: '/login/logout.php' } },
      ]) {
        const res = await client.callTool(call);
        assert.equal(res.isError, true);
      }
    } finally {
      await client.close();
    }
  });
});
