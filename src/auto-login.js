import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright';
import { browserOptions, microsoftOrigin, origin, sessionFile } from './config.js';
import { authenticatorCode } from './credentials.js';
import { isSignedOut, isSignInUrl, saveSession } from './session.js';

const stepTimeout = 30000;
const microsoftDeviceSignInOrigin = 'https://device.login.microsoftonline.com';
const allowedSubresourceProtocols = new Set(['https:', 'data:', 'blob:']);

function buildSignInSteps(page, { email, password, totpSecret }) {
  const next = page.locator('#idSIButton9');
  const submit = async (field, value, button = next) => {
    await field.fill(value);
    await button.filter({ visible: true }).first().click();
  };
  const emailPattern = new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const steps = new Map([
    [
      page.locator('#tilesHolder .table[role="button"]').filter({ hasText: emailPattern }),
      tile => tile.click(),
    ],
    [page.locator('#i0116'), field => submit(field, email)],
    [page.getByText(/^use your password$/i), link => link.click()],
    [page.locator('#i0118'), field => submit(field, password)],
    [page.locator('#skipMfaRegistrationLink'), link => link.click()],
    [page.locator('#idBtn_Back').and(page.getByRole('button', { name: /^no$/i })), button => button.click()],
  ]);

  if (totpSecret) {
    const otherMethods = page
      .locator('#idA_SAOTCS_Proofs, #signInAnotherWay')
      .or(page.getByText(/^(sign in another way|i can.t use my microsoft authenticator app right now)$/i));
    const codeMethod = page
      .locator('[data-value="PhoneAppOTP"], #idA_SAASTO_TOTP')
      .or(page.getByText(/^use a verification code( from my mobile app)?$/i));
    steps.set(otherMethods, link => link.click());
    steps.set(codeMethod, link => link.click());
    steps.set(page.locator('#idTxtBx_SAOTCC_OTC'), async field => {
      const remaining = 30000 - (Date.now() % 30000);
      if (remaining < 3000) await setTimeout(remaining + 100);
      await submit(field, authenticatorCode(totpSecret), page.locator('#idSubmit_SAOTCC_Continue'));
    });
  }
  return steps;
}

async function completeMicrosoftSignIn(page, credentials) {
  page.setDefaultTimeout(stepTimeout);
  const steps = buildSignInSteps(page, credentials);
  const returnedToService = page.waitForURL(url => url.origin === origin && !isSignInUrl(url), {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  returnedToService.catch(() => {});
  while (steps.size) {
    const [first, ...rest] = steps.keys();
    const controls = rest
      .reduce((combined, locator) => combined.or(locator), first)
      .filter({ visible: true });
    const returned = await Promise.race([
      returnedToService.then(() => true),
      controls
        .first()
        .waitFor({ state: 'visible' })
        .then(() => false),
    ]);
    if (returned) return;
    for (const [locator, action] of steps) {
      const control = locator.filter({ visible: true }).first();
      if (!(await control.isVisible())) continue;
      if (new URL(page.url()).origin !== microsoftOrigin) return returnedToService;
      steps.delete(locator);
      await action(control);
      break;
    }
  }
  await returnedToService;
}

function restrictSignInRequests(context) {
  return context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if ([origin, microsoftOrigin, microsoftDeviceSignInOrigin].includes(url.origin)) {
      return route.continue();
    }
    // Microsoft serves static sign-in assets from other origins.
    if (
      !request.isNavigationRequest() &&
      ['GET', 'HEAD'].includes(request.method()) &&
      allowedSubresourceProtocols.has(url.protocol)
    ) {
      return route.continue();
    }
    return route.abort();
  });
}

export async function autoLogin(credentials) {
  const browser = await chromium.launch({ ...browserOptions, headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await restrictSignInRequests(context);
    const page = await context.newPage();
    const dashboard = `${origin}/my/`;
    const response = await page.goto(dashboard, { waitUntil: 'domcontentloaded' });
    if (new URL(page.url()).origin !== microsoftOrigin) {
      if (!response?.ok() || (await isSignedOut(page))) throw new Error('Could not reach KEATS sign-in.');
    } else {
      await completeMicrosoftSignIn(page, credentials);
      const verified = await page.goto(dashboard, { waitUntil: 'domcontentloaded' });
      if (!verified?.ok() || (await isSignedOut(page))) {
        throw new Error('Could not verify the KEATS session.');
      }
    }
    return await saveSession(await context.cookies(origin), sessionFile);
  } finally {
    await browser.close();
  }
}
