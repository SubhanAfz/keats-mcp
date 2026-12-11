import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { microsoftOrigin, origin } from './config.js';

export const moodleSessionPattern = /^MoodleSession/i;
export const signedOutTitlePattern = /log in to (keats|moodle)/i;
export const loginLinkSelector = 'a[href*="/login/index.php"]';
export const loginLinkTextPattern = /^\s*log\s*in\s*$/i;
const signInPathPattern = /^\/+(login|auth\/oidc)\//i;

export class SignedOutError extends Error {
  constructor(
    message = 'Your KEATS session has expired. Run npm run login or configure npm run login -- --save-auto-login.',
  ) {
    super(message);
  }
}

export function isSignInUrl(value) {
  const url = new URL(value);
  if (url.origin === microsoftOrigin) return true;
  if (url.origin !== origin) return false;
  try {
    return signInPathPattern.test(decodeURIComponent(url.pathname));
  } catch {
    return signInPathPattern.test(url.pathname);
  }
}

export async function isSignedOut(page) {
  return (
    new URL(page.url()).origin !== origin ||
    isSignInUrl(page.url()) ||
    signedOutTitlePattern.test(await page.title()) ||
    (await page.locator(loginLinkSelector).filter({ hasText: loginLinkTextPattern }).count()) > 0
  );
}

export function openNoFollow(filePath) {
  return open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

// Never replace a working session with the anonymous cookie Moodle issues to visitors.
export async function saveSession(cookies, sessionFile) {
  if (!Array.isArray(cookies) || !cookies.some(cookie => moodleSessionPattern.test(cookie?.name ?? ''))) {
    throw new Error('No KEATS session cookie found.');
  }
  await writePrivateJson(sessionFile, cookies);
  return cookies;
}

export async function writePrivateJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
