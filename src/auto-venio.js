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
const venioCookieDomain = /^\.?venio\.kcl\.ac\.uk$/i;
const signInCookieDomains = /^(?:\.?venio\.kcl\.ac\.uk|(?:.*\.)?microsoftonline\.com)$/i;
const attendanceEndpoint = `${origin}/api/student/mark-attendance`;
const attendanceWindowEndpoint = `${origin}/api/activity/get-activity-attendance-window`;
const venioSessionFile = path.join(profile, 'venio-session.json');
const activityCard = 'div.border-b.rounded-lg.shadow-sm';
const recordedMessage = 'Attendance recorded successfully';
const preStartGraceMs = 15 * 60_000;
const postEndGraceMs = 0;
const defaultHttpTimeoutMs = 8_000;
const headless = process.env.AUTO_VENIO_HEADLESS === '1' ||
  (process.env.AUTO_VENIO_HEADLESS !== '0' && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

class VenioError extends Error {}

function isSignedInUrl(url) {
  return url.origin === origin && !/^\/(login|signin|callback)\/?$/.test(url.pathname);
}

function safeOriginPath(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return 'unknown-url';
  }
}

export function sanitizeError(error, fallback) {
  if (error instanceof VenioError) return error.message;
  if (error?.name === 'TimeoutError' || /timeout/i.test(error?.name || '') || /timeout/i.test(error?.message || '')) {
    return 'timed out';
  }
  return fallback;
}

async function withTimeout(ms, fn) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Request timed out');
      error.name = 'TimeoutError';
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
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
    recordedIds: new Set(records.map(record => Number(record.activity_datetime_id)))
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

export async function signIn(page, {
  isHeadless = headless,
  getCredentials = () => (autoLoginEnabled ? loadCredentials() : Promise.resolve(undefined)),
  runMicrosoftSignIn = completeMicrosoftSignIn
} = {}) {
  const response = await page.goto(origin, { waitUntil: 'domcontentloaded' }).catch(error => {
    throw new VenioError(`Venio could not be opened (${sanitizeError(error, 'navigation failed')}).`);
  });
  if (!response?.ok()) throw new VenioError('Venio could not be opened.');
  if (isSignedInUrl(new URL(page.url()))) return;

  const credentials = await getCredentials().catch(error => {
    throw new VenioError(error.message);
  });

  const maxAttempts = credentials && isHeadless ? 2 : 1;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let step = 'sign-in navigation';
    try {
      if (attempt > 1) {
        await page.context().clearCookies({ domain: signInCookieDomains });
      }
      await page.goto(`${origin}/signin`, { waitUntil: 'domcontentloaded' });
      const url = new URL(page.url());
      if (isSignedInUrl(url)) return;
      if (url.origin !== microsoftOrigin) throw new VenioError('Venio could not start King’s sign-in.');

      if (credentials) {
        step = 'Microsoft sign-in';
        await runMicrosoftSignIn(page, credentials, isSignedInUrl, { keepSignedIn: true });
        return;
      }
      break;
    } catch (error) {
      try {
        if (isSignedInUrl(new URL(page.url()))) return;
      } catch {}
      const reason = sanitizeError(error, `${step} failed`);
      lastError = `${safeOriginPath(page.url())}: ${reason}`;
      console.error(`Venio auto sign-in attempt ${attempt}/${maxAttempts} failed (${lastError})`);
    }
  }

  if (isHeadless) {
    throw new VenioError(`Venio sign-in could not finish automatically in headless mode${lastError ? ` (${lastError})` : ''}.`);
  }

  console.log('Finish King’s sign-in in the browser window.');
  await page.waitForURL(isSignedInUrl, { timeout: 300000, waitUntil: 'domcontentloaded' }).catch(() => {
    throw new VenioError('King’s sign-in did not finish.');
  });
}

async function readBrowserState(context) {
  const response = await context.request.get(`${origin}/`, { maxRedirects: 0, timeout: defaultHttpTimeoutMs });
  return response.status() === 200 ? parseVenioPage(await response.text()) : null;
}

function openVenioProfile() {
  return chromium.launchPersistentContext(profile, {
    ...browserOptions, headless, serviceWorkers: 'block'
  }).catch(() => {
    throw new VenioError('Could not open the KEATS browser profile. Check Chromium is installed and close any open KEATS login window.');
  });
}

async function readSignInCookies(context, reauthenticate) {
  return (await context.cookies()).filter(({ domain }) =>
    signInCookieDomains.test(domain) && !(reauthenticate && venioCookieDomain.test(domain)));
}

async function readProfileCookies(reauthenticate) {
  const context = await openVenioProfile();
  try {
    return await readSignInCookies(context, reauthenticate);
  } finally {
    await context.close().catch(() => {});
  }
}

async function browserSignInAndReadState({ reauthenticate, expectedUser, profileCookies }) {
  let browser;
  let context;
  try {
    if (reauthenticate || expectedUser !== undefined) {
      const cookies = profileCookies ?? await readProfileCookies(reauthenticate);
      browser = await chromium.launch({ ...browserOptions, headless });
      context = await browser.newContext({ serviceWorkers: 'block' });
      await context.addCookies(cookies);
    } else {
      context = await openVenioProfile();
    }
    await restrictSignInRequests(context, origin);
    const page = context.pages()[0] || await context.newPage();
    await signIn(page);
    const state = await readBrowserState(context);
    if (reauthenticate && !state) throw new VenioError('Venio session could not be verified after signing in again.');
    if (state && expectedUser !== undefined && state.user !== expectedUser) {
      throw new VenioError('Venio signed in to a different account.');
    }
    const verification = reauthenticate ? await probeBrowserSession(context, state) : undefined;
    if (verification === 'rejected') throw new VenioError('Venio still refused API authentication after signing in again.');
    const browserCookies = await context.cookies(origin);
    const cookies = new Map(browserCookies.map(cookie => [cookie.name, cookie.value]));
    return { cookies, browserCookies, state };
  } catch (error) {
    throw error instanceof VenioError ? error : new VenioError(`Venio browser sign-in ${sanitizeError(error, 'failed')}.`);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

function isAuthRedirect(result) {
  return result.status >= 300 && result.status < 400;
}

function isAuthFailure(result) {
  return isAuthRedirect(result) || (result.status === 401 && result.body?.message === 'Unauthenticated.');
}

function activityWindowUrl(state) {
  const activityId = Number(state.activities[0]?.id ?? state.recordedIds.values().next().value);
  return Number.isInteger(activityId) ? `${attendanceWindowEndpoint}/${activityId}` : null;
}

function apiVerification(status) {
  if (status === 401 || isAuthRedirect({ status })) return 'rejected';
  if (status < 200 || status >= 300) throw new VenioError(`Venio API verification returned HTTP ${status}.`);
  return 'verified';
}

async function probeBrowserSession(context, state) {
  const url = activityWindowUrl(state);
  if (!url) return 'no-activity';
  const response = await context.request.get(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${state.authToken}` },
    maxRedirects: 0,
    timeout: defaultHttpTimeoutMs
  });
  return apiVerification(response.status());
}

export async function verifyBrowserSession(page, refreshSession = browserSignInAndReadState) {
  const context = page.context();
  async function loadAttendancePage() {
    const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
    return response?.ok() ? parseVenioPage(await response.text()) : null;
  }
  const current = await loadAttendancePage();
  if (!current) throw new VenioError('Venio’s student attendance page could not be found.');
  const verification = await probeBrowserSession(context, current);
  if (verification !== 'rejected') return verification;

  const profileCookies = await readSignInCookies(context, true);
  const refreshed = await refreshSession({ reauthenticate: true, expectedUser: current.user, profileCookies });
  await context.clearCookies({ domain: venioCookieDomain });
  await context.addCookies(refreshed.browserCookies.filter(cookie => venioCookieDomain.test(cookie.domain)));
  const installed = await loadAttendancePage();
  if (!installed || installed.user !== current.user) throw new VenioError('Could not open the recovered Venio session.');
  const installedVerification = await probeBrowserSession(context, installed);
  if (installedVerification === 'rejected') throw new VenioError('Venio still refused API authentication after signing in again.');
  return installedVerification;
}

export function createVenioClient({
  fetchImpl = globalThis.fetch,
  browserRefresh = browserSignInAndReadState,
  sessionFile = venioSessionFile,
  httpTimeoutMs = defaultHttpTimeoutMs,
  now = () => Date.now()
} = {}) {
  let cookies = new Map();
  let cookiesLoaded = false;
  let state = null;
  let accountUser;
  let verification;
  let lastRefreshedAt = 0;
  let lastPrimeSource = 'http';
  let inFlightPrime = null;
  let inFlightReauthentication;
  let confirmedDuringPrime;

  async function readHttpState(sessionCookies) {
    if (!sessionCookies.size) return null;
    const { response, text } = await withTimeout(httpTimeoutMs, async signal => {
      const response = await fetchImpl(`${origin}/`, {
        headers: { cookie: formatCookieHeader(sessionCookies), accept: 'text/html' },
        redirect: 'manual',
        signal
      });
      const text = response.status === 200 ? await response.text() : '';
      return { response, text };
    });
    mergeSetCookies(sessionCookies, response);
    return response.status === 200 ? parseVenioPage(text) : null;
  }

  async function verifyHttpState(candidate, sessionCookies) {
    accountUser ??= candidate.user;
    if (candidate.user !== accountUser) {
      throw new VenioError('Venio signed in to a different account.');
    }
    const url = activityWindowUrl(candidate);
    if (!url) return 'no-activity';
    const status = await withTimeout(httpTimeoutMs, async signal => {
      const response = await fetchImpl(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${candidate.authToken}`,
          Cookie: formatCookieHeader(sessionCookies)
        },
        redirect: 'manual',
        signal
      });
      mergeSetCookies(sessionCookies, response);
      void response.body?.cancel().catch(() => {});
      return response.status;
    });
    const checked = apiVerification(status);
    if (checked === 'rejected') verification = 'rejected';
    return checked;
  }

  async function prime({ quiet = false, reauthenticate } = {}) {
    while (inFlightPrime) {
      if (!reauthenticate || inFlightReauthentication === reauthenticate || inFlightReauthentication === 'always') {
        return inFlightPrime;
      }
      await inFlightPrime.catch(() => {});
    }
    const started = now();
    const forceSignIn = reauthenticate === 'always';
    inFlightReauthentication = reauthenticate;
    confirmedDuringPrime = new Set();
    inFlightPrime = (async () => {
      let source = 'http';
      let nextCookies = cookiesLoaded ? new Map(cookies) : await loadSavedCookies(sessionFile);
      let next = forceSignIn ? null : await readHttpState(nextCookies).catch(() => null);
      let nextVerification = next ? await verifyHttpState(next, nextCookies) : undefined;
      if (!next || nextVerification === 'rejected') {
        if (nextVerification === 'rejected') console.log('Venio rejected the cached API session. Signing in again.');
        source = 'browser';
        const refresh = async freshSignIn => {
          const result = await browserRefresh({ reauthenticate: freshSignIn, expectedUser: accountUser });
          nextCookies = result.cookies;
          next = result.state || await readHttpState(nextCookies);
          if (!next) throw new VenioError('Venio session could not be primed.');
          nextVerification = await verifyHttpState(next, nextCookies);
        };
        const freshSignIn = Boolean(reauthenticate) || verification === 'rejected';
        if (freshSignIn) verification = 'rejected';
        await refresh(freshSignIn);
        if (!freshSignIn && nextVerification === 'rejected') await refresh(true);
      }
      if (nextVerification === 'rejected') {
        throw new VenioError('Venio still refused API authentication after signing in again.');
      }
      cookies = nextCookies;
      cookiesLoaded = true;
      for (const id of confirmedDuringPrime) next.recordedIds.add(id);
      state = next;
      verification = nextVerification;
      lastRefreshedAt = now();
      await saveCookies(cookies, sessionFile).catch(() => {});
      lastPrimeSource = source;
      if (!quiet || source === 'browser') {
        const status = verification === 'verified' ? 'API ready' : 'no activity available to verify API access';
        console.log(`Venio primed via ${source} (${state.activities.length} activities, ${status}) in ${now() - started}ms.`);
      }
      return state;
    })();
    try {
      return await inFlightPrime;
    } finally {
      inFlightPrime = null;
      inFlightReauthentication = undefined;
      confirmedDuringPrime = undefined;
    }
  }

  async function postCode(activityId, code) {
    const sessionCookies = cookies;
    const submissionState = state;
    try {
      return await withTimeout(httpTimeoutMs, async signal => {
        const response = await fetchImpl(attendanceEndpoint, {
          method: 'POST',
          redirect: 'manual',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${submissionState.authToken}`,
            Cookie: formatCookieHeader(sessionCookies)
          },
          body: JSON.stringify({
            activity_datetime_id: activityId,
            code,
            user: submissionState.user
          })
        });
        mergeSetCookies(sessionCookies, response);
        const body = await response.json().catch(() => null);
        const result = { ok: response.ok, status: response.status, body };
        if (state === submissionState && isAuthFailure(result)) verification = 'rejected';
        return result;
      });
    } catch (error) {
      throw new VenioError(`Venio submission request ${sanitizeError(error, 'failed')}.`);
    }
  }

  function ensureActivityEligible(activity) {
    if (state.recordedIds.has(Number(activity.id))) {
      console.log('Venio already recorded attendance for the current class.');
      return false;
    }
    const { unmarked } = selectActivities(state, now());
    if (!unmarked.length) {
      throw new VenioError('Venio has no class accepting a check-in code right now.');
    }
    if (unmarked.length > 1) {
      throw new VenioError('Run auto-venio in a terminal to choose between overlapping classes.');
    }
    if (Number(unmarked[0].id) !== Number(activity.id)) {
      throw new VenioError('The active Venio class changed during sign-in recovery.');
    }
    return true;
  }

  async function submitCode(code) {
    const started = now();
    const cached = selectActivities(state, started).unmarked;
    if (cached.length > 1) {
      throw new VenioError('Run auto-venio in a terminal to choose between overlapping classes.');
    }
    if (inFlightPrime) {
      await inFlightPrime.catch(error => {
        if (verification !== 'verified') throw error;
      });
    }
    if (!state || verification === 'rejected') await prime();
    if (cached[0] && !ensureActivityEligible(cached[0])) return;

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
    if (unmarked.length > 1) {
      throw new VenioError('Run auto-venio in a terminal to choose between overlapping classes.');
    }
    if (verification !== 'verified') throw new VenioError('Venio API authentication could not be verified.');

    const activity = cached[0] ?? unmarked[0];
    const previousState = state;
    const previousCookieHeader = formatCookieHeader(cookies);
    let result = await postCode(activity.id, code);
    if (isAuthFailure(result)) {
      await inFlightPrime?.catch(() => {});
      if (verification === 'verified' && state !== previousState &&
          (state.authToken !== previousState.authToken || formatCookieHeader(cookies) !== previousCookieHeader)) {
        if (!ensureActivityEligible(activity)) return;
        result = await postCode(activity.id, code);
      }
    }
    if (isAuthFailure(result)) {
      const prevToken = state.authToken;
      let triedBrowser = false;
      if (isAuthRedirect(result)) {
        triedBrowser = true;
        await prime({ reauthenticate: 'always' });
      } else {
        await prime({ quiet: true, reauthenticate: 'if-needed' });
        triedBrowser = lastPrimeSource === 'browser';
        if (!triedBrowser && state.authToken === prevToken) {
          triedBrowser = true;
          await prime({ reauthenticate: 'always' });
        }
      }
      if (!ensureActivityEligible(activity)) return;
      result = await postCode(activity.id, code);
      if (!triedBrowser && isAuthFailure(result)) {
        await prime({ reauthenticate: 'always' });
        if (!ensureActivityEligible(activity)) return;
        result = await postCode(activity.id, code);
      }
    }

    if (result.ok && result.body?.status === 'ok') {
      const id = Number(activity.id);
      state.recordedIds.add(id);
      confirmedDuringPrime?.add(id);
      lastRefreshedAt = now();
      const name = activity.activity?.TTD_Name || activity.id;
      console.log(`Venio recorded your attendance for ${name} in ${now() - started}ms.`);
      return;
    }
    if (result.ok && result.body && result.body.status !== 'ok') {
      throw new VenioError('Venio rejected the attendance code.');
    }
    throw new VenioError(`Venio returned HTTP ${result.status}. Check the attendance record before retrying.`);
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
        console.error(`Venio keep-alive failed: ${sanitizeError(error, 'refresh failed')}`);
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

  if (!response.ok) throw new VenioError(`Venio returned HTTP ${response.status}. Check the attendance record before retrying.`);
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
      context = await openVenioProfile();
      await restrictSignInRequests(context, origin);
      const page = context.pages()[0] || await context.newPage();
      await signIn(page);
      const verification = await verifyBrowserSession(page);
      const cookies = new Map((await context.cookies(origin)).map(cookie => [cookie.name, cookie.value]));
      await saveCookies(cookies).catch(() => {});
      if (signInOnly) console.log(verification === 'verified' ? 'Venio sign-in verified.' :
        'Signed in to Venio. No activity was available to verify API access.');
      else await markAttendance(page, args[0].trim());
    } catch (error) {
      console.error(error instanceof VenioError ? error.message : 'Could not complete the Venio check-in.');
      process.exitCode = 1;
    } finally {
      await context?.close().catch(() => {});
    }
  }
}
