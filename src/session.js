import { writeFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { microsoftOrigin, origin } from './config.js';

export class SignedOutError extends Error {
  constructor(message = 'Your KEATS session has expired. Run npm run login or configure npm run login -- --save-auto-login.') {
    super(message);
  }
}

export function isSignInUrl(value) {
  const url = new URL(value);
  return url.origin === microsoftOrigin || (url.origin === origin && /^\/(login|auth\/oidc)\//.test(url.pathname));
}

export async function isSignedOut(page) {
  return new URL(page.url()).origin !== origin || isSignInUrl(page.url()) ||
    /log in to (keats|moodle)/i.test(await page.title()) ||
    (await page.locator('a[href*="/login/index.php"]').filter({ hasText: /^\s*log\s*in\s*$/i }).count()) > 0;
}

// Never replace a working session with the anonymous cookie Moodle issues to visitors.
export async function saveSession(browser, origin, sessionFile) {
  const cookies = await browser.cookies(origin);
  if (!cookies.some(cookie => /^MoodleSession/i.test(cookie.name))) throw new Error('No KEATS session cookie found.');
  await writePrivateJson(sessionFile, cookies);
  return cookies;
}

export async function writePrivateJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}
