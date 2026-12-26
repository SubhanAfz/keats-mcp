import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { isVideo, transcribeSegments, transcribeVideo } from '../src/transcribe.js';
import { withTempDir } from './helpers.js';

test('recognizes video types and common video filenames', () => {
  assert.equal(isVideo('video/mp4', 'download'), true);
  assert.equal(isVideo('application/octet-stream', 'lecture.MOV'), true);
  assert.equal(isVideo('application/pdf', 'lecture.pdf'), false);
});

test('extracts audio and saves an OpenAI transcript, and reports API errors', async t => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg unavailable');
    return;
  }
  await withTempDir('keats-transcript-test-', async dir => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.OPENAI_API_KEY;
    try {
      const video = path.join(dir, 'lecture.mp4');
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=size=16x16:rate=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000',
        '-t',
        '1',
        '-c:v',
        'mpeg4',
        '-c:a',
        'aac',
        video,
      ]);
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
      if (process.platform !== 'win32') {
        assert.equal((await fs.stat(transcript)).mode & 0o777, 0o600);
      }
      globalThis.fetch = async () => new Response('rate limit exceeded', { status: 429 });
      await assert.rejects(transcribeVideo(video), /HTTP 429.*rate limit exceeded/);
      delete process.env.OPENAI_API_KEY;
      await assert.rejects(transcribeVideo(video), /OPENAI_API_KEY/);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
    }
  });
});

test('a rejected segment stops new uploads before the error body arrives', async t => {
  const files = ['first.mp3', 'second.mp3', 'reading.mp3', 'queued.mp3'];
  const reading = Promise.withResolvers();
  const reads = t.mock.method(fs, 'readFile', async file =>
    path.basename(file) === 'reading.mp3' ? reading.promise : Buffer.from('audio'),
  );
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const name = body.get('file').name;
    uploads.push(name);
    if (name !== 'first.mp3') return Response.json({ text: 'ok' });
    return {
      ok: false,
      status: 429,
      async text() {
        // A file read and a successful sibling can finish while this body is pending.
        reading.resolve(Buffer.from('audio'));
        await new Promise(resolve => setImmediate(resolve));
        return 'quota exceeded';
      },
    };
  });

  await assert.rejects(transcribeSegments('.', files, 'test-key'), /HTTP 429.*quota exceeded/);
  assert.deepEqual(uploads, ['first.mp3', 'second.mp3']);
  assert.equal(reads.mock.callCount(), 3);
});

test('transcribes segments concurrently, limits requests, preserves order, and aborts siblings on failure', async () => {
  await withTempDir('keats-segments-test-', async dir => {
    const originalFetch = globalThis.fetch;
    try {
      const files = Array.from({ length: 5 }, (_, i) => `audio-${i}.mp3`);
      await Promise.all(files.map(file => fs.writeFile(path.join(dir, file), file)));
      const pending = [];
      globalThis.fetch = async (_url, options) =>
        new Promise(resolve => pending.push({ name: options.body.get('file').name, resolve }));
      const result = transcribeSegments(dir, files, 'test-key');
      const waitFor = async count => {
        while (pending.length < count) await new Promise(resolve => setImmediate(resolve));
      };
      await waitFor(3);
      assert.equal(pending.length, 3);
      const finish = (index, text) =>
        pending.find(item => item.name === files[index]).resolve(Response.json({ text }));
      finish(2, 'third');
      await waitFor(4);
      finish(1, 'second');
      await waitFor(5);
      finish(4, 'fifth');
      finish(3, 'fourth');
      finish(0, 'first');
      assert.deepEqual(await result, ['first', 'second', 'third', 'fourth', 'fifth']);

      // Mid-way failure should abort in-flight sibling workers and not start remaining segments
      let abortedCount = 0;
      let started = 0;
      const resolvers = [];
      globalThis.fetch = async (_url, options) => {
        started++;
        if (options.signal.aborted) {
          abortedCount++;
          throw options.signal.reason ?? new Error('aborted');
        }
        return new Promise((resolve, reject) => {
          let settled = false;
          resolvers.push(value => {
            settled = true;
            resolve(value);
          });
          options.signal.addEventListener('abort', () => {
            if (!settled) abortedCount++;
            reject(options.signal.reason ?? new Error('aborted'));
          });
        });
      };
      const failing = transcribeSegments(dir, files, 'test-key');
      while (resolvers.length < 3) await new Promise(resolve => setImmediate(resolve));
      resolvers[1](new Response('quota exceeded', { status: 429 }));
      await assert.rejects(failing, /HTTP 429.*quota exceeded/);
      assert.equal(abortedCount, 2);
      assert.equal(started, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
