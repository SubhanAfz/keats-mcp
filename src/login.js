import { chromium } from 'playwright';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { saveCredentials, forgetCredentials } from './credentials.js';
import { isSignedOut, saveSession } from './session.js';
import { browserOptions, origin, profile, sessionFile } from './config.js';

async function manualLogin() {
  console.log('Sign in to KEATS in the browser, then press Enter here once your dashboard is visible.');
  const context = await chromium.launchPersistentContext(profile, { ...browserOptions, headless: false });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(`${origin}/my/`);
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try { await input.question('Press Enter to save the session: '); } finally { input.close(); }
    if (await isSignedOut(page)) throw new Error('Complete KEATS sign-in before saving the session.');
    await saveSession(context, origin, sessionFile);
    console.log('KEATS session saved.');
  } finally { await context.close(); }
}

async function configureAutoLogin() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Open a terminal to save your KEATS auto-login credentials.');
  console.log('Auto-login stores your password and authenticator setup key in a private file in the local KEATS profile.');
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (muted) callback();
      else process.stdout.write(chunk, encoding, callback);
    }
  });
  const input = createInterface({ input: process.stdin, output, terminal: true });
  const controller = new AbortController();
  input.once('close', () => controller.abort());
  const ask = async (prompt, hidden = false) => {
    if (hidden) {
      process.stdout.write(prompt);
      muted = true;
    }
    try { return await input.question(hidden ? '' : prompt, { signal: controller.signal }); }
    finally {
      if (hidden) process.stdout.write('\n');
      muted = false;
    }
  };

  try {
    const email = (await ask('KEATS email: ')).trim();
    const password = await ask('KEATS password: ', true);
    const totpSecret = (await ask('Authenticator setup key (Base32, leave blank to skip): ', true)).trim();
    await saveCredentials({ email, password, totpSecret });
    console.log('Auto-login enabled. The MCP server will use it when your KEATS session expires.');
  } finally { input.close(); }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 0) await manualLogin();
  else if (args.length === 1 && args[0] === '--save-auto-login') await configureAutoLogin();
  else if (args.length === 1 && args[0] === '--forget-auto-login') {
    await forgetCredentials();
    console.log('Saved KEATS auto-login credentials removed.');
  } else throw new Error('Usage: npm run login [-- --save-auto-login | -- --forget-auto-login]');
} catch (error) {
  console.error(error.name === 'AbortError' ? 'KEATS auto-login setup cancelled.' : error.message);
  process.exitCode = 1;
}
