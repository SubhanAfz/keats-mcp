import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVenioClient, parseVenioPage, sanitizeError, selectActivities, signIn, verifyBrowserSession } from '../src/auto-venio.js';

function venioHtml({ token = 'tok-1', user = 79986, activities = [], records = [] } = {}) {
  const esc = value => JSON.stringify(value).replaceAll('"', '&quot;');
  return `<main id="app"><current-activity auth-token="${token}" :user="${user}" :student-activities="${esc(activities)}" :attendance-records="${esc(records)}"></current-activity></main>`;
}

const sampleActivity = {
  id: 167460,
  attendance_starts_at: '2026-11-26T12:00:00+00:00',
  attendance_ends_at: '2026-11-26T14:00:00+00:00',
  activity: { TTD_Name: '6CCS3CIS' }
};

test('parseVenioPage and selectActivities extract primed state and filter live unmarked classes', () => {
  assert.equal(parseVenioPage('<html><body>Please sign in</body></html>'), null);

  const activities = [
    { id: 1, attendance_starts_at: '2026-11-26T10:00:00+00:00', attendance_ends_at: '2026-11-26T11:00:00+00:00' },
    { id: 2, attendance_starts_at: '2026-11-26T12:00:00+00:00', attendance_ends_at: '2026-11-26T14:00:00+00:00' },
    { id: 3, attendance_starts_at: '2026-11-26T12:00:00+00:00', attendance_ends_at: '2026-11-26T13:00:00+00:00' }
  ];
  const state = parseVenioPage(venioHtml({ activities, records: [{ activity_datetime_id: 2 }] }));
  assert.equal(state.authToken, 'tok-1');
  assert.equal(state.user, 79986);

  const selected = selectActivities(state, Date.parse('2026-11-26T12:05:00Z'));
  assert.equal(selected.alreadyRecorded, true);
  assert.deepEqual(selected.unmarked.map(a => a.id), [3]);
});

test('createVenioClient recovers via HTTP when token refreshes and via Chromium when HTTP token is stale', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'venio-client-test-'));
  try {
    // 1. HTTP-only recovery when GET / issues a fresh token
    let httpBrowserCalls = 0;
    let httpPostCalls = 0;
    const httpAuthHeaders = [];
    const httpClient = createVenioClient({
      sessionFile: join(dir, 'http-session.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        httpBrowserCalls++;
        return {
          cookies: new Map([['venio_attendance_management_session', 'sess-1']]),
          state: parseVenioPage(venioHtml({ token: 'tok-1', activities: [sampleActivity] }))
        };
      },
      fetchImpl: async (url, init = {}) => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response(venioHtml({ token: 'tok-refreshed', activities: [sampleActivity] }), { status: 200 });
        }
        httpPostCalls++;
        httpAuthHeaders.push(init.headers.Authorization);
        assert.deepEqual(JSON.parse(init.body), { activity_datetime_id: 167460, code: '123456', user: 79986 });
        if (httpPostCalls === 1) return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });
    await httpClient.prime({ quiet: true });
    await httpClient.submitCode('123456');
    assert.equal(httpBrowserCalls, 1);
    assert.equal(httpPostCalls, 2);
    assert.deepEqual(httpAuthHeaders, ['Bearer tok-1', 'Bearer tok-refreshed']);

    // Already recorded in memory: subsequent submit skips without another POST
    await httpClient.submitCode('999999');
    assert.equal(httpPostCalls, 2);

    // 2. Reopen Venio with a new login when GET / returns the same rejected token
    let staleBrowserCalls = 0;
    let stalePostCalls = 0;
    const staleAuthHeaders = [];
    const staleClient = createVenioClient({
      sessionFile: join(dir, 'stale-session.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async ({ reauthenticate } = {}) => {
        staleBrowserCalls++;
        const suffix = reauthenticate ? 2 : 1;
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${suffix}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-browser-${suffix}`, activities: [sampleActivity] }))
        };
      },
      fetchImpl: async (url, init = {}) => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response(venioHtml({ token: 'tok-browser-1', activities: [sampleActivity] }), { status: 200 });
        }
        stalePostCalls++;
        staleAuthHeaders.push(init.headers.Authorization);
        assert.deepEqual(JSON.parse(init.body), { activity_datetime_id: 167460, code: '654321', user: 79986 });
        if (init.headers.Authorization !== 'Bearer tok-browser-2') {
          return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
        }
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });
    await staleClient.prime({ quiet: true });
    await staleClient.submitCode('654321');
    assert.equal(staleBrowserCalls, 2);
    assert.equal(stalePostCalls, 2);
    assert.deepEqual(staleAuthHeaders, ['Bearer tok-browser-1', 'Bearer tok-browser-2']);

    // 3. Forced Chromium fallback when HTTP returns a DIFFERENT token that is still rejected with 401 Unauthenticated
    let diffBrowserCalls = 0;
    let diffPostCalls = 0;
    const diffAuthHeaders = [];
    const diffClient = createVenioClient({
      sessionFile: join(dir, 'diff-session.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        diffBrowserCalls++;
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${diffBrowserCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-browser-${diffBrowserCalls}`, activities: [sampleActivity] }))
        };
      },
      fetchImpl: async (url, init = {}) => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response(venioHtml({ token: 'tok-http-also-bad', activities: [sampleActivity] }), { status: 200 });
        }
        diffPostCalls++;
        diffAuthHeaders.push(init.headers.Authorization);
        if (init.headers.Authorization !== 'Bearer tok-browser-2') {
          return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
        }
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });
    await diffClient.prime({ quiet: true });
    await diffClient.submitCode('777777');
    assert.equal(diffBrowserCalls, 2);
    assert.equal(diffPostCalls, 3);
    assert.deepEqual(diffAuthHeaders, ['Bearer tok-browser-1', 'Bearer tok-http-also-bad', 'Bearer tok-browser-2']);

    // 4. Recovery launches Chromium at most once when prime() already fell back to Chromium
    let onceBrowserCalls = 0;
    let oncePostCalls = 0;
    const onceClient = createVenioClient({
      sessionFile: join(dir, 'once-session.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        onceBrowserCalls++;
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${onceBrowserCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-once-${onceBrowserCalls}`, activities: [sampleActivity] }))
        };
      },
      fetchImpl: async url => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response('', { status: 302, headers: { location: '/login' } });
        }
        oncePostCalls++;
        return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
      }
    });
    await onceClient.prime({ quiet: true });
    await assert.rejects(onceClient.submitCode('888888'), /HTTP 401/);
    assert.equal(onceBrowserCalls, 2);
    assert.equal(oncePostCalls, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createVenioClient handles 302 recovery, rechecks eligibility after recovery, blocks overlaps, and enforces deadlines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'venio-redirect-test-'));
  try {
    // 302 redirect triggers Chromium recovery and retries POST when class is still sole eligible
    let browserCalls = 0;
    let postCalls = 0;
    const redirectClient = createVenioClient({
      sessionFile: join(dir, 'redirect.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        browserCalls++;
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${browserCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-${browserCalls}`, activities: [sampleActivity] }))
        };
      },
      fetchImpl: async url => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response('', { status: 302, headers: { location: '/login' } });
        }
        postCalls++;
        if (postCalls === 1) return new Response('', { status: 302, headers: { location: 'https://venio.kcl.ac.uk/login' } });
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });
    await redirectClient.prime({ quiet: true });
    await redirectClient.submitCode('654321');
    assert.equal(browserCalls, 2);
    assert.equal(postCalls, 2);

    // Recovery recheck: if refreshed schedule shows the class is already recorded, do not retry POST
    let recheckBrowserCalls = 0;
    let recheckPostCalls = 0;
    const recheckClient = createVenioClient({
      sessionFile: join(dir, 'recheck.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        recheckBrowserCalls++;
        const records = recheckBrowserCalls > 1 ? [{ activity_datetime_id: sampleActivity.id }] : [];
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${recheckBrowserCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-${recheckBrowserCalls}`, activities: [sampleActivity], records }))
        };
      },
      fetchImpl: async () => {
        recheckPostCalls++;
        return new Response('', { status: 302, headers: { location: '/login' } });
      }
    });
    await recheckClient.prime({ quiet: true });
    await recheckClient.submitCode('654321');
    assert.equal(recheckBrowserCalls, 2);
    assert.equal(recheckPostCalls, 1);

    // Recovery recheck: a different class being recorded must NOT count as success for the original class
    const otherActivity = { ...sampleActivity, id: 167499 };
    let otherRecheckCalls = 0;
    const otherRecheckClient = createVenioClient({
      sessionFile: join(dir, 'other-recheck.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        otherRecheckCalls++;
        const acts = otherRecheckCalls > 1 ? [otherActivity] : [sampleActivity];
        const records = otherRecheckCalls > 1 ? [{ activity_datetime_id: otherActivity.id }] : [];
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${otherRecheckCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-${otherRecheckCalls}`, activities: acts, records }))
        };
      },
      fetchImpl: async () => new Response('', { status: 302, headers: { location: '/login' } })
    });
    await otherRecheckClient.prime({ quiet: true });
    await assert.rejects(otherRecheckClient.submitCode('654321'), /no class accepting/);

    // Overlapping classes require manual selection and send no POST
    const overlapActivity = { ...sampleActivity, id: 167461 };
    let overlapPosts = 0;
    const overlapClient = createVenioClient({
      sessionFile: join(dir, 'overlap.json'),
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => ({
        cookies: new Map([['venio_attendance_management_session', 'sess']]),
        state: parseVenioPage(venioHtml({ token: 'tok', activities: [sampleActivity, overlapActivity] }))
      }),
      fetchImpl: async () => {
        overlapPosts++;
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });
    await overlapClient.prime({ quiet: true });
    await assert.rejects(overlapClient.submitCode('123456'), /overlapping classes/);
    assert.equal(overlapPosts, 0);

    // Stalled response body aborts at httpTimeoutMs
    const stallClient = createVenioClient({
      sessionFile: join(dir, 'stall.json'),
      httpTimeoutMs: 50,
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => ({
        cookies: new Map([['venio_attendance_management_session', 'sess']]),
        state: parseVenioPage(venioHtml({ token: 'tok', activities: [sampleActivity] }))
      }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => new Promise(() => {})
      })
    });
    await stallClient.prime({ quiet: true });
    await assert.rejects(stallClient.submitCode('123456'), /timed out/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('signIn retries navigation failures with cleared cookies and never logs raw secret values', async () => {
  let cleared = 0;
  let signinNavs = 0;
  let currentUrl = 'https://venio.kcl.ac.uk/login';
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const page = {
      url: () => currentUrl,
      context: () => ({ clearCookies: async () => { cleared++; } }),
      goto: async url => {
        if (url === 'https://venio.kcl.ac.uk') {
          currentUrl = 'https://venio.kcl.ac.uk/login';
          return { ok: () => true };
        }
        signinNavs++;
        if (signinNavs === 1) {
          currentUrl = 'https://venio.kcl.ac.uk/signin';
          throw new Error('page.goto: Timeout 30000ms exceeded. secret=SUPER_SECRET_PASSWORD');
        }
        currentUrl = 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize';
        return { ok: () => true };
      }
    };
    await signIn(page, {
      isHeadless: true,
      getCredentials: async () => ({ email: 'a@example.invalid', password: 'SUPER_SECRET_PASSWORD', totpSecret: '' }),
      runMicrosoftSignIn: async () => {
        currentUrl = 'https://venio.kcl.ac.uk/';
      }
    });
    assert.equal(signinNavs, 2);
    assert.equal(cleared, 1);
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /SUPER_SECRET_PASSWORD/);
    assert.match(logged[0], /timed out/);
    assert.equal(sanitizeError(new Error('Cookie: venio_attendance_management_session=SECRET'), 'refresh failed'), 'refresh failed');
  } finally {
    console.error = origError;
  }
});

test('Venio recovery rejects a different account without using or saving its session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'venio-account-test-'));
  const sessionFile = join(dir, 'session.json');
  let recoverViaBrowser = false;
  const submittedUsers = [];
  const client = createVenioClient({
    sessionFile,
    now: () => Date.parse('2026-11-26T12:05:00Z'),
    browserRefresh: async ({ reauthenticate }) => ({
      cookies: new Map([['session', reauthenticate ? 'another-account' : 'original-account']]),
      state: parseVenioPage(venioHtml({ user: reauthenticate ? 42 : 79986, activities: [sampleActivity] }))
    }),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/')) {
        return recoverViaBrowser
          ? new Response(null, { status: 302, headers: { location: '/login' } })
          : new Response(venioHtml({ user: 42, activities: [sampleActivity] }), {
            headers: { 'Set-Cookie': 'session=another-account' }
          });
      }
      submittedUsers.push(JSON.parse(init.body).user);
      return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
    }
  });
  try {
    await client.prime({ quiet: true });
    for (const useBrowser of [false, true]) {
      recoverViaBrowser = useBrowser;
      await assert.rejects(client.submitCode('123456'), /different account/);
      assert.deepEqual(JSON.parse(await readFile(sessionFile, 'utf8')), [['session', 'original-account']]);
    }
    assert.deepEqual(submittedUsers, [79986, 79986]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('terminal session verification replaces a rejected token before the attendance form', async () => {
  let cachedCookie = 'stale';
  let status = 401;
  let activities = [sampleActivity];
  const cookie = { name: 'session', value: 'fresh', domain: 'venio.kcl.ac.uk' };
  const microsoftCookie = { name: 'sign-in', value: 'active', domain: '.login.microsoftonline.com' };
  const checkedTokens = [];
  const context = {
    cookies: async () => [microsoftCookie, { ...cookie, value: cachedCookie }],
    clearCookies: async ({ domain }) => {
      assert.match('venio.kcl.ac.uk', domain);
      assert.doesNotMatch('keats.kcl.ac.uk', domain);
      assert.doesNotMatch('login.microsoftonline.com', domain);
      cachedCookie = undefined;
    },
    addCookies: async cookies => {
      assert.equal(cachedCookie, undefined);
      assert.deepEqual(cookies, [cookie]);
      cachedCookie = cookies[0].value;
    },
    request: {
      get: async (url, options) => {
        assert.equal(url, `https://venio.kcl.ac.uk/api/activity/get-activity-attendance-window/${sampleActivity.id}`);
        checkedTokens.push(options.headers.Authorization);
        const result = cachedCookie === 'fresh' && status === 401 ? 200 : status;
        return { ok: () => result === 200, status: () => result };
      }
    }
  };
  const page = {
    context: () => context,
    goto: async () => ({ ok: () => true, text: async () => venioHtml({ token: cachedCookie, activities }) })
  };

  const verification = await verifyBrowserSession(page, async options => {
    assert.deepEqual(options, { reauthenticate: true, expectedUser: 79986, profileCookies: [microsoftCookie] });
    assert.equal(cachedCookie, 'stale');
    return { browserCookies: [cookie] };
  });
  assert.equal(verification, 'verified');
  assert.equal(cachedCookie, 'fresh');
  assert.deepEqual(checkedTokens, ['Bearer stale', 'Bearer fresh']);

  status = 503;
  await assert.rejects(verifyBrowserSession(page), /API verification returned HTTP 503/);
  activities = [];
  assert.equal(await verifyBrowserSession(page), 'no-activity');
});
