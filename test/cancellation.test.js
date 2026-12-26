import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanEnv, repoRoot, withTempDir } from './helpers.js';

// Pause each lookup at the indicated fetch before cancelling it over MCP.
const cases = [
  ['course', { course_id: 42 }, '/course/view.php'],
  ['read_page', { url: '/my/' }, '/my/'],
  ['deadlines', {}, '/calendar/view.php'],
  ['list_courses', {}, '/my/courses.php'],
  ['list_courses', {}, '/lib/ajax/service.php'],
];

test('cancelling an MCP lookup stops its in-flight KEATS request', async t => {
  await withTempDir('keats-cancel-', async dir => {
    const cookie = {
      name: 'MoodleSession',
      value: 'test',
      domain: 'keats.kcl.ac.uk',
      path: '/',
      secure: true,
    };
    await writeFile(join(dir, 'keats-session.json'), JSON.stringify([cookie]));
    const mock = `
      const targets = ${JSON.stringify(cases.map(([, , path]) => path))};
      let pending;
      globalThis.fetch = async (url, { signal }) => {
        const html = text => Object.defineProperty(
          new Response(text, { headers: { 'content-type': 'text/html' } }), 'url', { value: url.href });
        if (url.pathname === '/probe') return html(pending.aborted ? 'stopped' : 'running');
        if (url.pathname === '/my/courses.php' && targets[0] === '/lib/ajax/service.php') {
          return html('<script>{"sesskey":"fixture"}</script>');
        }
        targets.shift();
        pending = signal;
        console.error(url.pathname);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      };`;
    const transport = new StdioClientTransport({
      command: process.execPath,
      cwd: repoRoot,
      args: ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, 'src/index.js'],
      env: cleanEnv({ KEATS_PROFILE: dir, KEATS_AUTO_LOGIN: '0', KEATS_KEEP_ALIVE_INTERVAL_SECONDS: '0' }),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '1' });
    const lines = createInterface({ input: transport.stderr });
    try {
      await client.connect(transport);
      for (const [name, args, path] of cases) {
        await t.test(`${name} at ${path}`, async () => {
          const controller = new AbortController();
          const started = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
          const call = client.callTool({ name, arguments: args }, undefined, { signal: controller.signal });
          try {
            assert.deepEqual(await started, [path]);
          } finally {
            controller.abort('cancel lookup');
            await assert.rejects(call, /cancel lookup/);
          }
          // Client rejection alone succeeds even if the server keeps fetching.
          const probe = await client.callTool({ name: 'read_page', arguments: { url: '/probe' } });
          assert.equal(JSON.parse(probe.content[0].text).text, 'stopped');
        });
      }
    } finally {
      lines.close();
      await client.close();
    }
  });
});
