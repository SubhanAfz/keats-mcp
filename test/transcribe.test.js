import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isVideo, transcribeVideo } from '../src/transcribe.js';

test('recognizes video types and common video filenames', () => {
  assert.equal(isVideo('video/mp4', 'download'), true);
  assert.equal(isVideo('application/octet-stream', 'lecture.MOV'), true);
  assert.equal(isVideo('application/pdf', 'lecture.pdf'), false);
});

test('extracts audio and saves an OpenAI transcript, and reports API errors', async t => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { t.skip('ffmpeg unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keats-transcript-test-'));
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    const video = path.join(dir, 'lecture.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=16x16:rate=1', '-f', 'lavfi', '-i', 'sine=frequency=1000', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', video]);
    process.env.OPENAI_API_KEY = 'test-key';
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      assert.equal(options.body.get('model'), 'gpt-transcribe');
      assert.ok(options.body.get('file').size > 0);
      return Response.json({ text: 'Lecture transcript.' });
    };
    const transcript = await transcribeVideo(video);
    assert.equal(await fs.readFile(transcript, 'utf8'), 'Lecture transcript.\n');
    if (process.platform !== 'win32') assert.equal((await fs.stat(transcript)).mode & 0o777, 0o600);
    globalThis.fetch = async () => new Response('', { status: 429 });
    await assert.rejects(transcribeVideo(video), /HTTP 429/);
    delete process.env.OPENAI_API_KEY;
    await assert.rejects(transcribeVideo(video), /OPENAI_API_KEY/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('transcribes segments concurrently, limits requests, and preserves their order', async () => {
  const { transcribeSegments } = await import('../src/transcribe.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keats-segments-test-'));
  const originalFetch = globalThis.fetch;
  try {
    const files = Array.from({ length: 5 }, (_, i) => `audio-${i}.mp3`);
    await Promise.all(files.map(file => fs.writeFile(path.join(dir, file), file)));
    const pending = [];
    globalThis.fetch = async (_url, options) => new Promise(resolve => pending.push({ name: options.body.get('file').name, resolve }));
    const result = transcribeSegments(dir, files, 'test-key');
    const waitFor = async count => { while (pending.length < count) await new Promise(resolve => setImmediate(resolve)); };
    await waitFor(3);
    assert.equal(pending.length, 3);
    const finish = (index, text) => pending.find(item => item.name === files[index]).resolve(Response.json({ text }));
    finish(2, 'third');
    await waitFor(4);
    finish(1, 'second');
    await waitFor(5);
    finish(4, 'fifth');
    finish(3, 'fourth');
    finish(0, 'first');
    assert.deepEqual(await result, ['first', 'second', 'third', 'fourth', 'fifth']);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
