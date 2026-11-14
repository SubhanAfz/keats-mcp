import { writeFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// Never replace a working session with the anonymous cookie Moodle issues to visitors.
export async function saveSession(browser, origin, sessionFile) {
  const cookies = await browser.cookies(origin);
  if (!cookies.some(cookie => /^MoodleSession/i.test(cookie.name))) throw new Error('No KEATS session cookie found.');
  const temp = `${sessionFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(cookies), { mode: 0o600, flag: 'wx' });
    await rename(temp, sessionFile);
  } finally { await unlink(temp).catch(() => {}); }
}
