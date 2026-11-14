import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { keatsUrl } from '../src/config.js';
import { allowRequest } from '../src/browser.js';

test('URL validation restricts requests to KEATS', () => {
  assert.equal(keatsUrl('/my/').href, 'https://keats.kcl.ac.uk/my/');
  for (const url of ['https://evil.example/', 'https://keats.kcl.ac.uk.evil.example/', 'https://user@keats.kcl.ac.uk/']) assert.throws(() => keatsUrl(url));
});
test('only allow known read-only Moodle AJAX calls', () => {
  const req = (method, url, body) => ({ method: () => method, url: () => url, postData: () => body });
  const url = 'https://keats.kcl.ac.uk/lib/ajax/service.php';
  assert.equal(allowRequest(req('POST', url, JSON.stringify([{ methodname: 'core_course_get_enrolled_courses_by_timeline_classification' }]))), true);
  assert.equal(allowRequest(req('POST', url, JSON.stringify([{ methodname: 'mod_assign_save_submission' }]))), false);
  assert.equal(allowRequest(req('POST', url, 'invalid')), false);
  assert.equal(allowRequest(req('GET', 'https://example.com/', '')), false);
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
