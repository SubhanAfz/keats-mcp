import { chromium } from 'playwright';
import { readFile, access } from 'node:fs/promises';
import { saveSession } from './session.js';
import { browserOptions, origin, profile, sessionFile, keatsUrl } from './config.js';

let contextPromise;
let refreshTimer;
let refreshing = false;

async function refreshSession() {
  if (refreshing) return;
  refreshing = true;
  try { await readPage('/my/'); } catch { /* An expired session requires login. */ }
  finally { refreshing = false; }
}

export async function startSessionRefresh() {
  try { await access(sessionFile); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await context();
  void refreshSession();
}
export async function context() {
  if (!contextPromise) {
    contextPromise = chromium.launchPersistentContext(profile, { ...browserOptions, headless: true }).then(async browser => {
      try { await browser.addCookies(JSON.parse(await readFile(sessionFile, 'utf8'))); }
      catch (error) { if (error.code !== 'ENOENT') { await browser.close(); throw error; } }
      if (!refreshTimer) {
        refreshTimer = setInterval(() => void refreshSession(), 15 * 60 * 1000);
        refreshTimer.unref();
      }
      return browser;
    }).catch(error => {
      contextPromise = undefined;
      throw new Error(`Could not open the KEATS browser profile. Close the login browser or another server using it. ${error.message}`);
    });
  }
  return contextPromise;
}

export function allowRequest(request) {
  const url = new URL(request.url());
  if (url.origin !== origin) return false;
  if (request.method() === 'GET') return true;
  // Moodle populates some dashboards through these read-only AJAX functions.
  if (request.method() !== 'POST' || url.pathname !== '/lib/ajax/service.php') return false;
  try {
    const calls = JSON.parse(request.postData() || '');
    const allowed = new Set(['core_course_get_enrolled_courses_by_timeline_classification', 'core_calendar_get_action_events_by_timesort', 'core_calendar_get_calendar_upcoming_view']);
    return Array.isArray(calls) && calls.length > 0 && calls.every(call => allowed.has(call.methodname));
  } catch { return false; }
}

export async function readPage(url) {
  const target = keatsUrl(url);
  const browser = await context();
  const page = await browser.newPage();
  try {
    // Reading pages must not submit forms or follow SSO redirects with an expired session.
    await page.route('**/*', route => {
      const request = route.request();
      if (!allowRequest(request)) return route.abort();
      return route.continue();
    });
    const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (!response || !response.ok()) throw new Error(`KEATS returned HTTP ${response?.status() ?? 'unknown'}.`);
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const signedOut = await page.evaluate(() => [...document.querySelectorAll('a[href]')].some(a => /\/login\/index\.php(?:[?#]|$)/.test(a.getAttribute('href') || '') && /^log\s*in$/i.test((a.innerText || '').trim())));
    if (new URL(page.url()).origin !== origin || page.url().includes('/login/') || signedOut || /log in to (keats|moodle)/i.test(await page.title())) throw new Error('You are not signed in to KEATS, or your session has expired. Run npm run login.');
    await saveSession(browser, origin, sessionFile);
    const result = await page.evaluate(() => {
      const main = document.querySelector('[role="main"], main, #region-main') || document.body;
      const links = [...main.querySelectorAll('a[href]')].map(a => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim(), url: a.href })).filter(a => a.text && /^https?:/.test(a.url));
      return { title: document.title, url: location.href, text: (main.innerText || '').trim().slice(0, 50000), links: links.slice(0, 500) };
    });
    return result;
  } catch (error) {
    if (/net::ERR_BLOCKED_BY_CLIENT|net::ERR_FAILED/.test(error.message)) throw new Error('KEATS redirected to sign-in or another site. Run npm run login and try again.');
    throw error;
  } finally { await page.close(); }
}
