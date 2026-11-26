import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVenioClient, parseVenioPage, selectActivities } from '../src/auto-venio.js';

function venioHtml({ token = 'tok-1', user = 79986, activities = [], records = [] } = {}) {
  const esc = value => JSON.stringify(value).replaceAll('"', '&quot;');
  return `<main id="app"><current-activity auth-token="${token}" :user="${user}" :student-activities="${esc(activities)}" :attendance-records="${esc(records)}" :hide-process-code="false"></current-activity></main>`;
}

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

test('createVenioClient submits directly over HTTP using primed state and retries once on Unauthenticated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'venio-client-test-'));
  const sessionFile = join(dir, 'venio-session.json');
  try {
    const activity = {
      id: 167460,
      attendance_starts_at: '2026-11-26T12:00:00+00:00',
      attendance_ends_at: '2026-11-26T14:00:00+00:00',
      activity: { TTD_Name: '6CCS3CIS' }
    };
    let browserCalls = 0;
    let postCalls = 0;
    const authHeaders = [];

    const client = createVenioClient({
      sessionFile,
      now: () => Date.parse('2026-11-26T12:05:00Z'),
      browserRefresh: async () => {
        browserCalls++;
        return {
          cookies: new Map([['venio_attendance_management_session', `sess-${browserCalls}`]]),
          state: parseVenioPage(venioHtml({ token: `tok-${browserCalls}`, activities: [activity] }))
        };
      },
      fetchImpl: async (url, init = {}) => {
        if (url === 'https://venio.kcl.ac.uk/') {
          return new Response(venioHtml({ token: 'tok-refreshed', activities: [activity] }), { status: 200 });
        }
        postCalls++;
        authHeaders.push(init.headers.Authorization);
        const payload = JSON.parse(init.body);
        assert.deepEqual(payload, { activity_datetime_id: 167460, code: '123456', user: 79986 });
        if (postCalls === 1) {
          return Response.json({ message: 'Unauthenticated.' }, { status: 401 });
        }
        return Response.json({ status: 'ok' }, { status: 200 });
      }
    });

    await client.prime({ quiet: true });
    assert.equal(browserCalls, 1);

    await client.submitCode('123456');
    assert.equal(postCalls, 2);
    assert.deepEqual(authHeaders, ['Bearer tok-1', 'Bearer tok-refreshed']);

    // Already recorded in memory: subsequent submit should skip without another POST
    await client.submitCode('999999');
    assert.equal(postCalls, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
