import { createInterface } from 'node:readline/promises';
import { chromium } from 'playwright';
import { completeMicrosoftSignIn, restrictSignInRequests } from './auto-login.js';
import { autoLoginEnabled, browserOptions, microsoftOrigin, profile } from './config.js';
import { loadCredentials } from './credentials.js';

const origin = 'https://venio.kcl.ac.uk';
const attendanceEndpoint = `${origin}/api/student/mark-attendance`;
const activityCard = 'div.border-b.rounded-lg.shadow-sm';
const recordedMessage = 'Attendance recorded successfully';
const headless = process.env.AUTO_VENIO_HEADLESS === '1' ||
  (process.env.AUTO_VENIO_HEADLESS !== '0' && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

class VenioError extends Error {}

function isSignedInUrl(url) {
  return url.origin === origin && !/^\/(login|signin|callback)\/?$/.test(url.pathname);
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
    if (signInOnly) console.log('Venio sign-in verified.');
    else await markAttendance(page, args[0].trim());
  } catch (error) {
    console.error(error instanceof VenioError ? error.message : 'Could not complete the Venio check-in.');
    process.exitCode = 1;
  } finally {
    await context?.close();
  }
}
