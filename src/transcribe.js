import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const execFileAsync = promisify(execFile);
const videoExtensions = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mpeg', '.mpg', '.ogv']);

export function isVideo(contentType, filename) {
  return /^video\//i.test(contentType) || videoExtensions.has(path.extname(filename).toLowerCase());
}

export async function transcribeVideo(videoPath) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('Set OPENAI_API_KEY to enable video transcription.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keats-audio-'));
  try {
    try {
      await execFileAsync('ffmpeg', ['-nostdin', '-v', 'error', '-i', videoPath, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-f', 'segment', '-segment_time', '600', '-reset_timestamps', '1', path.join(dir, 'audio-%06d.mp3')]);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Install ffmpeg and make it available on PATH to transcribe videos.');
      throw new Error('Could not extract audio from the video. Check that it has an audio track and ffmpeg supports it.');
    }
    const files = (await fs.readdir(dir)).filter(name => /^audio-\d+\.mp3$/.test(name)).sort();
    if (!files.length) throw new Error('The video did not produce any audio to transcribe.');
    const parts = await transcribeSegments(dir, files, key);
    const transcriptPath = `${videoPath}.transcript.txt`;
    await fs.writeFile(transcriptPath, `${parts.join('\n\n')}\n`, { flag: 'wx', mode: 0o600 });
    return transcriptPath;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Limit concurrent requests to avoid sending an entire long recording at once.
export async function transcribeSegments(dir, files, key) {
  const parts = new Array(files.length);
  let next = 0;
  let failure;
  async function worker() {
    while (!failure && next < files.length) {
      const index = next++;
      try {
        const file = files[index];
        const audio = await fs.readFile(path.join(dir, file));
        const form = new FormData();
        form.append('model', 'gpt-transcribe');
        form.append('file', new Blob([audio], { type: 'audio/mpeg' }), file);
        const response = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
        if (!response.ok) throw new Error(`OpenAI transcription failed (HTTP ${response.status}).`);
        const result = await response.json();
        if (typeof result.text !== 'string') throw new Error('OpenAI returned an invalid transcription response.');
        parts[index] = result.text.trim();
      } catch (error) {
        failure ||= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, files.length) }, () => worker()));
  if (failure) throw failure;
  return parts;
}
