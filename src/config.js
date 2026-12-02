import os from 'node:os';
import path from 'node:path';

export const origin = 'https://keats.kcl.ac.uk';
export const microsoftOrigin = 'https://login.microsoftonline.com';
export const profile = path.resolve(process.env.KEATS_PROFILE || path.join(os.homedir(), '.local', 'share', 'keats-mcp', 'browser'));
export const sessionFile = path.join(profile, 'keats-session.json');
export const credentialsFile = path.join(profile, 'keats-auto-login.json');
export const autoLoginEnabled = process.env.KEATS_AUTO_LOGIN !== '0';
export const downloads = path.resolve(process.env.KEATS_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', 'keats-mcp'));
export const browserOptions = { executablePath: process.env.KEATS_CHROMIUM_PATH || undefined };

export function keatsUrl(value) {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('Only https://keats.kcl.ac.uk URLs are supported.');
  return url;
}

export function keepAliveConfig() {
  const maxSeconds = Math.floor((2 ** 31 - 1) / 1000);
  const seconds = Number(process.env.KEATS_KEEP_ALIVE_INTERVAL_SECONDS?.trim() || '900');
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > maxSeconds) {
    throw new Error(`KEATS_KEEP_ALIVE_INTERVAL_SECONDS must be a whole number from 0 to ${maxSeconds}.`);
  }
  if (seconds === 0) return null;
  try {
    return {
      url: keatsUrl(process.env.KEATS_KEEP_ALIVE_URL?.trim() || '/my/'),
      intervalMs: seconds * 1000
    };
  } catch {
    throw new Error('KEATS_KEEP_ALIVE_URL must be a KEATS page path or URL.');
  }
}
