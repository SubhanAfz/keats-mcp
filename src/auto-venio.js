import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { completeMicrosoftSignIn, restrictSignInRequests } from './auto-login.js';
import { autoLoginEnabled, browserOptions, microsoftOrigin, profile } from './config.js';
import { loadCredentials } from './credentials.js';

const origin = 'https://venio.kcl.ac.uk';
const attendanceEndpoint = `${origin}/api/student/mark-attendance`;
const venioSessionFile = path.join(profile, 'venio-session.json');
const activityCard = 'div.border-b.rounded-lg.shadow-sm';
const recordedMessage = 'Attendance recorded successfully';
const preStartGraceMs = 15 * 60_000;
const postEndGraceMs = 0;
const headless = process.env.AUTO_VENIO_HEADLESS === '1' ||
  (process.env.AUTO_VENIO_HEADLESS !== '0' && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

class VenioError extends Error {}

function isSignedInUrl(url) {
  return url.origin === origin && !/^\/(login|signin|callback)\/?$/.test(url.pathname);
}

export function parseVenioPage(html) {
  const $ = cheerio.load(html);
  const el = $('current-activity');
  if (!el.length) return null;
  const authToken = el.attr('auth-token')?.trim();
  const user = Number(el.attr(':user'));
  if (!authToken || !Number.isFinite(user)) return null;
  let activities;
  let records;
  try {
    activities = JSON.parse(el.attr(':student-activities') || '[]');
    records = JSON.parse(el.attr(':attendance-records') || '[]');
  } catch {
    return null;
  }
  if (!Array.isArray(activities) || !Array.isArray(records)) return null;
  return {
    authToken,
    user,
    activities,
    recordedIds: new Set(records.map(record => Number(record.activity_datetime_id))),
    hideProcessCode: el.attr(':hide-process-code') === 'true'
  };
}

function parseActivityTime(value) {
  if (!value) return NaN;
  return Date.parse(value);
}

export function selectActivities(state, now = Date.now()) {
  const live = [];
  let alreadyRecorded = false;
  for (const activity of state?.activities || []) {
    const start = parseActivityTime(activity.attendance_starts_at || activity.TTD_StartDateTime);
    const end = parseActivityTime(activity.attendance_ends_at || activity.TTD_EndDateTime);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (now < start - preStartGraceMs || now > end + postEndGraceMs) continue;
    if (state.recordedIds.has(Number(activity.id))) {
      alreadyRecorded = true;
      continue;
    }
    live.push({ activity, start });
  }
  live.sort((a, b) => a.start - b.start);
  return { unmarked: live.map(item => item.activity), alreadyRecorded };
}

function mergeSetCookies(cookies, response) {
  const headers = response.headers.getSetCookie?.() || [];
  for (const header of headers) {
    const [pair, ...attrs] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = !value || attrs.some(attr => /^max-age\s*=\s*0$/i.test(attr.trim()));
    if (expired) cookies.delete(name);
    else cookies.set(name, value);
  }
}

function formatCookieHeader(cookies) {
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function loadSavedCookies(file = venioSessionFile) {
  try {
    const entries = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(entries)) return new Map();
    return new Map(entries.filter(item => Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string'));
  } catch {
    return new Map();
  }
}

async function saveCookies(cookies, file = venioSessionFile) {
  if (!cookies.size) return;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify([...cookies.entries()]), { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(file, 0o600);
}

async function signIn(page) {
  const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
  if (!response?.ok()) throw new VenioError('Venio could not be opened.');
  if (isSignedInUrl(new URL(page.url()))) return;

  const credentials = autoLoginEnabled ? await loadCredentials().catch(error => {
    throw new VenioError(error.message);
  }) : undefined;

  const maxAttempts = credentials && headless ? 2 : 1;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      await page.context().clearCookies();
    }
    await page.goto(`${origin}/signin`, { waitUntil: 'domcontentloaded' });
    const url = new URL(page.url());
    if (isSignedInUrl(url)) return;
    if (url.origin !== microsoftOrigin) throw new VenioError('Venio could not start King’s sign-in.');

    if (credentials) {
      try {
        await completeMicrosoftSignIn(page, credentials, isSignedInUrl, { keepSignedIn: true });
        return;
      } catch (error) {
        if (isSignedInUrl(new URL(page.url()))) return;
        const stuck = new URL(page.url());
        lastError = `${stuck.origin}${stuck.pathname}: ${error.message}`;
        console.error(`Venio auto sign-in attempt ${attempt}/${maxAttempts} failed (${lastError})`);
      }
    }
  }

  if (headless) {
    throw new VenioError(`Venio sign-in could not finish automatically in headless mode${lastError ? ` (${lastError})` : ''}.`);
  }

  console.log('Finish King’s sign-in in the browser window.');
  await page.waitForURL(isSignedInUrl, { timeout: 300000, waitUntil: 'domcontentloaded' }).catch(() => {
    throw new VenioError('King’s sign-in did not finish.');
  });
}

async function browserSignInAndReadState() {
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      ...browserOptions, headless, serviceWorkers: 'block'
    }).catch(() => {
      throw new VenioError('Could not open the KEATS browser profile. Check Chromium is installed and close any open KEATS login window.');
    });
    await restrictSignInRequests(context, origin);
    const page = context.pages()[0] || await context.newPage();
    await signIn(page);
    const raw = await context.request.get(`${origin}/`, { maxRedirects: 0 });
    const html = raw.status() === 200 ? await raw.text() : '';
    const cookies = new Map((await context.cookies(origin)).map(cookie => [cookie.name, cookie.value]));
    return { cookies, state: parseVenioPage(html) };
  } finally {
    await context?.close();
  }
}

export function createVenioClient({
  fetchImpl = globalThis.fetch,
  browserRefresh = browserSignInAndReadState,
  sessionFile = venioSessionFile,
  now = () => Date.now()
} = {}) {
  let cookies = new Map();
  let cookiesLoaded = false;
  let state = null;
  let lastRefreshedAt = 0;
  let inFlightPrime = null;

  async function refreshHttp() {
    if (!cookiesLoaded) {
      cookies = await loadSavedCookies(sessionFile);
      cookiesLoaded = true;
    }
    if (!cookies.size) return null;
    const response = await fetchImpl(`${origin}/`, {
      headers: { cookie: formatCookieHeader(cookies), accept: 'text/html' },
      redirect: 'manual'
    });
    mergeSetCookies(cookies, response);
    if (response.status !== 200) return null;
    const parsed = parseVenioPage(await response.text());
    if (!parsed) return null;
    state = parsed;
    lastRefreshedAt = now();
    await saveCookies(cookies, sessionFile).catch(() => {});
    return state;
  }

  async function prime({ quiet = false } = {}) {
    if (inFlightPrime) return inFlightPrime;
    const started = now();
    inFlightPrime = (async () => {
      let source = 'http';
      let next = await refreshHttp().catch(() => null);
      if (!next) {
        source = 'browser';
        const result = await browserRefresh();
        cookies = result.cookies;
        cookiesLoaded = true;
        await saveCookies(cookies, sessionFile).catch(() => {});
        next = result.state || await refreshHttp();
        if (!next) throw new VenioError('Venio session could not be primed.');
        state = next;
        lastRefreshedAt = now();
      }
      if (!quiet || source === 'browser') {
        console.log(`Venio primed via ${source} (${state.activities.length} activities) in ${now() - started}ms.`);
      }
      return state;
    })();
    try {
      return await inFlightPrime;
    } finally {
      inFlightPrime = null;
    }
  }

  async function postCode(activityId, code) {
    const response = await fetchImpl(attendanceEndpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${state.authToken}`,
        Cookie: formatCookieHeader(cookies)
      },
      body: JSON.stringify({
        activity_datetime_id: activityId,
        code,
        user: state.user
      })
    });
    mergeSetCookies(cookies, response);
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  }

  async function submitCode(code) {
    const started = now();
    if (!state) await prime();

    let { unmarked, alreadyRecorded } = selectActivities(state, now());
    if (!unmarked.length) {
      if (alreadyRecorded && now() - lastRefreshedAt < 60_000) {
        console.log('Venio already recorded attendance for the current class.');
        return;
      }
      await prime({ quiet: true });
      ({ unmarked, alreadyRecorded } = selectActivities(state, now()));
      if (!unmarked.length) {
        if (alreadyRecorded) {
          console.log('Venio already recorded attendance for the current class.');
          return;
        }
        throw new VenioError('Venio has no class accepting a check-in code right now.');
      }
    }

    let lastError;
    for (const activity of unmarked) {
      let result = await postCode(activity.id, code);
      if (result.status === 401 && result.body?.message === 'Unauthenticated.') {
        await prime();
        result = await postCode(activity.id, code);
      }
      if (result.ok && result.body?.status === 'ok') {
        state.recordedIds.add(Number(activity.id));
        lastRefreshedAt = now();
        const name = activity.activity?.TTD_Name || activity.id;
        console.log(`Venio recorded your attendance for ${name} in ${now() - started}ms.`);
        return;
      }
      const detail = result.body?.message || result.body?.error || result.body?.status;
      lastError = `Venio returned HTTP ${result.status}${detail ? ` (${detail})` : ''}`;
    }
    throw new VenioError(`${lastError || 'Venio rejected the attendance code'}.`);
  }

  function startKeepAlive(intervalMs = 5 * 60_000) {
    let lastActivities = -1;
    const tick = async quiet => {
      try {
        const primed = await prime({ quiet });
        if (quiet && primed.activities.length !== lastActivities) {
          console.log(`Venio schedule updated (${primed.activities.length} activities).`);
        }
        lastActivities = primed.activities.length;
      } catch (error) {
        console.error(`Venio keep-alive failed: ${error.message}`);
      }
    };
    void tick(false);
    const timer = setInterval(() => { void tick(true); }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { prime, submitCode, startKeepAlive };
}

function activityDetails(control) {
  return control.evaluate((element, selector) =>
    element.closest(selector)?.firstElementChild?.innerText.trim(), activityCard);
}

async function chooseActivity(activities) {
  if (activities.length === 1) return activities[0];
  if (!process.stdin.isTTY) throw new VenioError('Run auto-venio in a terminal to choose between overlapping classes.');

  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    activities.forEach(({ details }, index) => console.log(`${index + 1}. ${details.replace(/\s*\n\s*/g, ' · ')}`));
    const choice = (await input.question('Which class are you checking into? ')).trim();
    const activity = activities[Number(choice) - 1];
    if (!/^\d+$/.test(choice) || !activity) throw new VenioError('Choose a class number from the list.');
    return activity;
  } finally { input.close(); }
}

async function markAttendance(page, code) {
  const ready = page.getByText('Activity name', { exact: true }).first().or(
    page.getByText('No class is scheduled at this time', { exact: true }));
  await ready.waitFor({ timeout: 15000 }).catch(() => {
    throw new VenioError('Venio’s student attendance page could not be found.');
  });

  const codeField = page.locator('input#code:enabled:visible');
  const form = page.locator('form').filter({ has: codeField });
  const attend = form.getByRole('button', { name: 'Attend', exact: true });
  const switchButtons = page.getByRole('button', { name: 'Mark attendance for this instead', exact: true });
  const activities = [];
  if (await attend.isVisible()) activities.push({ details: await activityDetails(attend) });
  for (const button of await switchButtons.all()) {
    activities.push({ details: await activityDetails(button), button });
  }
  if (!activities.length) {
    if (await page.getByText(recordedMessage, { exact: true }).isVisible()) {
      console.log('Venio already recorded attendance for the current class.');
      return;
    }
    throw new VenioError('Venio has no class accepting a check-in code right now.');
  }
  if (activities.some(activity => !activity.details)) throw new VenioError('Venio’s class details could not be read.');

  const { details, button } = await chooseActivity(activities);
  if (button) await button.click();
  const submit = await attend.elementHandle();
  if (await activityDetails(submit) !== details) throw new VenioError('The selected Venio class changed. Run auto-venio again.');

  let response;
  try {
    await codeField.fill(code);
    [response] = await Promise.all([
      page.waitForResponse(response => response.url() === attendanceEndpoint && response.request().method() === 'POST',
        { timeout: 15000 }).then(async response => ({
        ok: response.ok(),
        status: response.status(),
        body: await response.json().catch(() => null)
      })),
      submit.click()
    ]);
  } catch {
    throw new VenioError('Venio did not confirm the submission. Check the attendance record before retrying.');
  }

  if (!response.ok) {
    const detail = response.body?.message || response.body?.error || response.body?.status;
    throw new VenioError(`Venio returned HTTP ${response.status}${detail ? ` (${detail})` : ''}. Check the attendance record before retrying.`);
  }
  if (response.body && response.body.status !== 'ok') throw new VenioError('Venio rejected the attendance code.');

  // Venio can reload the page before Playwright reads the response body.
  const recorded = await page.waitForFunction(({ selector, details }) =>
    [...document.querySelectorAll(selector)].some(card =>
      card.firstElementChild?.innerText.trim() === details && card.querySelector('.green-circle')),
  { selector: activityCard, details }, { timeout: 10000 }).catch(() => null);
  if (!recorded && !response.body) throw new VenioError('Venio did not confirm the submission. Check the attendance record before retrying.');
  console.log(recorded ? 'Venio recorded your attendance.' :
    'Venio accepted the code. The refreshed attendance record could not be verified.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const signInOnly = args[0] === '--sign-in';
  const usage = 'Usage: npm run auto-venio -- <attendance-code> or npm run auto-venio -- --sign-in';
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
  } else if (args.length !== 1 || !args[0].trim()) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    let context;
    try {
      context = await chromium.launchPersistentContext(profile, {
        ...browserOptions, headless, serviceWorkers: 'block'
      }).catch(() => {
        throw new VenioError('Could not open the KEATS browser profile. Check Chromium is installed and close any open KEATS login window.');
      });
      await restrictSignInRequests(context, origin);
      const page = context.pages()[0] || await context.newPage();
      await signIn(page);
      const cookies = new Map((await context.cookies(origin)).map(cookie => [cookie.name, cookie.value]));
      await saveCookies(cookies).catch(() => {});
      if (signInOnly) console.log('Venio sign-in verified.');
      else await markAttendance(page, args[0].trim());
    } catch (error) {
      console.error(error instanceof VenioError ? error.message : 'Could not complete the Venio check-in.');
      process.exitCode = 1;
    } finally {
      await context?.close();
    }
  }
}
