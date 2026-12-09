import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('..', import.meta.url));

export function cleanEnv(overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('KEATS_') && !key.startsWith('OPENAI_')) {
      env[key] = value;
    }
  }
  return { ...env, KEATS_NO_ENV_FILE: '1', ...overrides };
}

export async function withTempDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function runModuleScript(script, env = {}, timeout = 15000) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}

export async function startShareServer(dir, startupTimeoutMs = 10000) {
  const child = spawn(process.execPath, ['src/share-server.js'], {
    cwd: repoRoot,
    env: cleanEnv({
      KEATS_DOWNLOAD_DIR: dir,
      KEATS_SHARE_HOST: '127.0.0.1',
      KEATS_SHARE_PORT: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit').catch(() => {});
    }
  };
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(startupTimer);
        child.off('exit', onExit);
        child.off('error', onError);
        child.stdout.off('data', onData);
      };
      const onExit = code => {
        cleanup();
        reject(new Error(`share-server exited (${code}): ${stderr}`));
      };
      const onError = error => {
        cleanup();
        reject(error);
      };
      const onData = chunk => {
        stdout += chunk.toString('utf8');
        const match = /ready \(127\.0\.0\.1:(\d+)\)/.exec(stdout);
        if (match) {
          cleanup();
          resolve(Number(match[1]));
        }
      };
      const startupTimer = setTimeout(() => {
        cleanup();
        reject(new Error(`share-server timed out during startup: ${stderr}`));
      }, startupTimeoutMs);
      child.once('exit', onExit);
      child.once('error', onError);
      child.stdout.on('data', onData);
    });
    return { port, origin: `http://127.0.0.1:${port}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
