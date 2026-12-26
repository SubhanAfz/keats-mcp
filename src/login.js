import './env.js';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { browserOptions, origin, profile, sessionFile } from './config.js';
import { forgetCredentials, saveCredentials } from './credentials.js';
import { isSignedOut, saveSession } from './session.js';

async function hasSignedInPage(context) {
  for (const page of context.pages()) {
    if (!page.isClosed() && !(await isSignedOut(page))) return true;
  }
  return false;
}

async function manualLogin() {
  const { chromium } = await import('playwright');
  console.log('Sign in to KEATS in the browser, then press Enter here once your dashboard is visible.');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(profile, { ...browserOptions, headless: false });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${origin}/my/`);
    const input = createInterface({ input: process.stdin, output: process.stdout });
    const controller = new AbortController();
    input.once('close', () => controller.abort());
    try {
      await input.question('Press Enter to save the session: ', { signal: controller.signal });
    } finally {
      input.close();
    }
    if (!(await hasSignedInPage(context))) {
      throw new Error('Complete KEATS sign-in before saving the session.');
    }
    await saveSession(await context.cookies(origin), sessionFile);
    console.log('KEATS session saved.');
  } finally {
    await context.close();
  }
}

async function configureAutoLogin() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Open a terminal to save your KEATS auto-login credentials.');
  }
  console.log(
    'Auto-login stores your password and authenticator setup key in a private file in the local KEATS profile.',
  );
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (muted) callback();
      else process.stdout.write(chunk, encoding, callback);
    },
  });
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const controller = new AbortController();
  input.once('close', () => controller.abort());
  const ask = async (prompt, hidden = false) => {
    if (hidden) {
      process.stdout.write(prompt);
      muted = true;
    }
    try {
      return await input.question(hidden ? '' : prompt, { signal: controller.signal });
    } finally {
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
  } finally {
    input.close();
  }
}

let isAutoLoginSetup = false;
try {
  const args = process.argv.slice(2);
  if (args.length === 0) await manualLogin();
  else if (args.length === 1 && args[0] === '--save-auto-login') {
    isAutoLoginSetup = true;
    await configureAutoLogin();
  } else if (args.length === 1 && args[0] === '--forget-auto-login') {
    await forgetCredentials();
    console.log('Saved KEATS auto-login credentials removed.');
  } else throw new Error('Usage: npm run login [-- --save-auto-login | -- --forget-auto-login]');
} catch (error) {
  if (error?.name === 'AbortError') {
    console.error(isAutoLoginSetup ? 'KEATS auto-login setup cancelled.' : 'KEATS sign-in cancelled.');
  } else {
    console.error(error?.message ?? String(error));
  }
  process.exitCode = 1;
}
