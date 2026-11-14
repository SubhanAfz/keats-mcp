import { chromium } from 'playwright';
import { saveSession } from './session.js';
import { createInterface } from 'node:readline/promises';
import { browserOptions, origin, profile, sessionFile } from './config.js';

console.log('Sign in to KEATS in the browser, then press Enter here once your dashboard is visible.');
const context = await chromium.launchPersistentContext(profile, { ...browserOptions, headless: false });
try {
  const page = context.pages()[0] || await context.newPage();
  await page.goto(`${origin}/my/`);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try { await input.question('Press Enter to save the session: '); } finally { input.close(); }
  if (new URL(page.url()).origin !== origin || await page.locator('a[href*="/login/index.php"]').filter({ hasText: /^log\s*in$/i }).count()) throw new Error('Complete KEATS sign-in before saving the session.');
  await saveSession(context, origin, sessionFile);
  console.log('KEATS session saved.');
} finally { await context.close(); }
