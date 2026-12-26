import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const videoExtensions = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mpeg', '.mpg', '.ogv']);
const ffmpegTimeoutMs = 10 * 60 * 1000;
const segmentRequestTimeoutMs = 2 * 60 * 1000;

export function isVideo(contentType, filename) {
  return /^video\//i.test(contentType) || videoExtensions.has(path.extname(filename).toLowerCase());
}

export async function transcribeVideo(videoPath, { signal } = {}) {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error('Set OPENAI_API_KEY to enable video transcription.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keats-audio-'));
  try {
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-i',
          videoPath,
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '32k',
          '-f',
          'segment',
          '-segment_time',
          '600',
          '-reset_timestamps',
          '1',
          path.join(dir, 'audio-%06d.mp3'),
        ],
        { timeout: ffmpegTimeoutMs, ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (error?.killed) {
        throw new Error('Timed out while extracting audio from the video.', { cause: error });
      }
      if (error?.code === 'ENOENT') {
        throw new Error('Install ffmpeg and make it available on PATH to transcribe videos.', {
          cause: error,
        });
      }
      throw new Error(
        'Could not extract audio from the video. Check that it has an audio track and ffmpeg supports it.',
        { cause: error },
      );
    }
    const files = (await fs.readdir(dir)).filter(name => /^audio-\d+\.mp3$/.test(name)).toSorted();
    if (!files.length) throw new Error('The video did not produce any audio to transcribe.');
    const parts = await transcribeSegments(dir, files, key, { signal });
    const transcriptPath = `${videoPath}.transcript.txt`;
    await fs.writeFile(transcriptPath, `${parts.join('\n\n')}\n`, { flag: 'wx', mode: 0o600 });
    return transcriptPath;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Limit concurrent requests to avoid sending an entire long recording at once.
export async function transcribeSegments(dir, files, key, { signal } = {}) {
  const parts = Array.from({ length: files.length });
  const controller = new AbortController();
  const baseSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let next = 0;
  let failure;
  let rejected = false;

  async function worker() {
    while (!rejected && !baseSignal.aborted && next < files.length) {
      const index = next++;
      try {
        const file = files[index];
        const audio = await fs.readFile(path.join(dir, file));
        if (rejected || baseSignal.aborted) break;
        const form = new FormData();
        form.append('model', 'gpt-transcribe');
        form.append('file', new Blob([audio], { type: 'audio/mpeg' }), file);
        const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}` },
          body: form,
          signal: AbortSignal.any([baseSignal, AbortSignal.timeout(segmentRequestTimeoutMs)]),
        });
        if (!response.ok) {
          // Stop scheduling uploads now. Aborting the fetch would also discard the error body.
          rejected = true;
          let detail = '';
          try {
            detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
          } catch {
            await response.body?.cancel().catch(() => {});
          }
          throw new Error(
            detail
              ? `OpenAI transcription failed (HTTP ${response.status}): ${detail}`
              : `OpenAI transcription failed (HTTP ${response.status}).`,
          );
        }
        const result = await response.json();
        if (typeof result.text !== 'string') {
          throw new Error('OpenAI returned an invalid transcription response.');
        }
        parts[index] = result.text.trim();
      } catch (error) {
        if (!failure) {
          failure = error;
          controller.abort(error);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
  if (failure) throw failure;
  if (signal?.aborted) throw signal.reason ?? new DOMException('Transcription aborted.', 'AbortError');
  return parts;
}
