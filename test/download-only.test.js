import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('downloads default to no transcription even with an OpenAI key configured', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'keats-download-only-test-'));
  const profile = path.join(dir, 'profile');
  await mkdir(profile);
  await writeFile(path.join(profile, 'keats-session.json'), JSON.stringify([{ name: 'MoodleSession', value: 'test', domain: 'keats.kcl.ac.uk', path: '/', expires: -1, secure: true }]));
  const script = `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { downloadFile } from './src/download.js';
    const requests = [];
    globalThis.fetch = async url => {
      requests.push(String(url));
      assert.equal(new URL(url).hostname, 'keats.kcl.ac.uk', 'download-only must not send audio to a transcription service');
      return new Response('video bytes', { headers: { 'content-type': 'video/mp4', 'content-disposition': 'attachment; filename="lecture.mp4"' } });
    };
    for (const options of [undefined, { transcribe: false }]) {
      const file = await downloadFile('/pluginfile.php/123/lecture.mp4', options);
      assert.deepEqual(file.transcript, { skipped: true });
      assert.equal(await readFile(file.path, 'utf8'), 'video bytes');
    }
    assert.equal(requests.length, 2);
  `;
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, KEATS_PROFILE: profile, KEATS_DOWNLOAD_DIR: path.join(dir, 'downloads'), OPENAI_API_KEY: 'test-key' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
