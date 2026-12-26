import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanEnv, repoRoot } from './helpers.js';
import context from './timetable-context.json' with { type: 'json' };

const calendar = (...events) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    ...events.map(event => `BEGIN:VEVENT\n${event}\nEND:VEVENT`),
    'END:VCALENDAR',
  ]
    .join('\n')
    .replaceAll('\n', '\r\n');
const week = { from: '2026-03-23', to: '2026-03-31' };

async function timetableTool(client) {
  const tool = (await client.listTools()).tools.find(item => item.name === 'timetable');
  assert.doesNotMatch(JSON.stringify(tool), /private-test/);
  return tool;
}

async function server(t, feeds) {
  const client = new Client({ name: 'test', version: '1' });
  const mock = `const feeds = ${JSON.stringify(feeds)};
    globalThis.fetch = async (url, options) => {
      if (String(url) !== 'https://example.invalid/private-test' || options.redirect !== 'error' || options.headers?.cookie) throw Error('unexpected request');
      const body = feeds.shift();
      if (body?.language && new Headers(options.headers).get('accept-language') !== body.language) return new Response(null, {status: 500});
      if (!body) throw Error(String(url));
      return new Response(body.calendar ?? body, {status: typeof body === 'number' ? body : 200});
    };`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    cwd: repoRoot,
    args: ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, 'src/index.js'],
    env: cleanEnv({
      KEATS_TIMETABLE_URL: 'webcal://example.invalid/private-test',
      KEATS_KEEP_ALIVE_INTERVAL_SECONDS: '0',
    }),
    stderr: 'pipe',
  });
  let logs = '';
  transport.stderr.on('data', chunk => {
    logs += chunk;
  });
  t.after(async () => {
    await client.close();
    assert.doesNotMatch(logs, /private-test/);
  });
  await client.connect(transport);
  const trace = process.env.TIMETABLE_TRACE === '1';
  if (trace) t.diagnostic(JSON.stringify({ context, prompt: t.name, tool: await timetableTool(client) }));
  return {
    client,
    call: async args => {
      const result = await client.callTool({ name: 'timetable', arguments: args });
      assert.doesNotMatch(JSON.stringify(result), /private-test/);
      assert.ok(!result.isError, result.content[0].text);
      const answer = JSON.parse(result.content[0].text);
      if (trace) t.diagnostic(JSON.stringify({ args, answer }));
      return answer;
    },
  };
}

const examDay = { from: '2026-03-31', to: '2026-03-31' };
const exam = 'UID:exam\nDTSTART;VALUE=DATE:20260331\nSUMMARY:Exam';

test('Can you read my timetable for 31 March from the university feed?', async t => {
  const { call } = await server(t, [{ calendar: calendar(exam), language: 'en-GB' }]);
  const result = await call(examDay);
  assert.equal(result.freshness, 'fresh');
  assert.equal(result.events[0].summary, 'Exam');
});

test('What format is my 31 March exam? Is it confirmed?', async t => {
  const { call } = await server(t, [calendar(`${exam}\nDESCRIPTION:Exam format:  \\nVenue: Hall`)]);
  const day = await call(examDay);
  assert.equal(day.events[0].examFormat, undefined);
  assert.equal(day.events[0].status, undefined);
  assert.deepEqual(
    day.events.map(e => [e.start, e.end]),
    [['2026-03-31', '2026-04-01']],
  );
});

test('Which TEST101 tutorials run from 23 March through April? Include moves and cancellations.', async t => {
  const tutorial =
    'UID:series\nSUMMARY:TEST101 Tutorial\nSTATUS:CONFIRMED\nDTSTART;TZID=Europe/London:20260323T100000\nDTEND;TZID=Europe/London:20260323T110000\nRRULE:FREQ=WEEKLY;COUNT=5\nEXDATE;TZID=Europe/London:20260406T100000\nLOCATION:Hall\\, A';
  const { client, call } = await server(t, [
    calendar(
      `${tutorial}\nSEQUENCE:2`,
      `${tutorial.replace('Hall', 'Old')}\nSEQUENCE:1`,
      'UID:series\nRECURRENCE-ID:20260413T090000Z\nDTSTART:20260414T120000Z\nLOCATION:Room 2',
      'UID:series\nRECURRENCE-ID;TZID=Europe/London:20260420T100000\nSTATUS:CANCELLED',
      exam,
    ),
  ]);
  const tool = await timetableTool(client);
  assert.equal(tool?.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['from', 'module', 'refresh', 'to']);
  const result = await call({ ...week, to: '2026-04-30', module: 'test101' });
  assert.deepEqual(
    result.events.map(e => [e.start, e.location, e.status]),
    [
      ['2026-03-23T10:00:00+00:00', 'Hall, A', 'CONFIRMED'],
      ['2026-03-30T10:00:00+01:00', 'Hall, A', 'CONFIRMED'],
      ['2026-04-14T13:00:00+01:00', 'Room 2', 'CONFIRMED'],
      ['2026-04-20T10:00:00+01:00', 'Hall, A', 'CANCELLED'],
    ],
  );
  assert.equal(result.events[2].end, '2026-04-14T14:00:00+01:00');
  assert.equal(result.changes, null);
  const day = await call(examDay);
  assert.equal(day.freshness, 'cached');
  assert.deepEqual(
    day.events.map(e => e.summary),
    ['Exam'],
  );
});

test('Refresh my timetable. Did my TEST exam move out of March? Retry if the feed fails.', async t => {
  const exam =
    'UID:test\nDTSTART:20260329T233000Z\nSUMMARY:Exam\nDESCRIPTION:Module TEST\\nExam format: Ope\n n book\\nhttps://example.invalid/private-test\nLOCATION:Hall A';
  const moved = exam.replace('20260329T233000Z', '20260402T090000').replace('Hall A', 'Hall B');
  const { call } = await server(t, [
    503,
    calendar(exam),
    '<html>login</html>',
    calendar(exam).slice(0, -5),
    calendar(moved),
  ]);
  const query = { ...week, refresh: true, module: 'test' };
  const first = await call(query);
  assert.equal(first.freshness, 'unavailable');
  assert.equal(first.events, null);
  const good = await call(query);
  assert.equal(good.freshness, 'fresh');
  assert.equal(good.events[0].start, '2026-03-30T00:30:00+01:00');
  assert.equal(good.events[0].examFormat, 'Open book');
  for (let i = 0; i < 2; i++) {
    const failure = await call(i === 0 ? query : week);
    assert.equal(failure.freshness, 'stale');
    assert.equal(failure.fetchedAt, good.fetchedAt);
    assert.deepEqual(failure.events, good.events);
    assert.equal(failure.changes, null);
  }
  const changed = await call(query);
  assert.deepEqual(changed.events, []);
  assert.equal(changed.comparedTo, good.fetchedAt);
  assert.equal(changed.changes[0].before.location, 'Hall A');
  assert.equal(changed.changes[0].after.location, 'Hall B');
  assert.equal(changed.changes[0].after.start, '2026-04-02T09:00:00+01:00');
  assert.equal(changed.changes[0].type, 'changed');
});

test('Did the university cancel my exam or just remove the listing? Check each refresh.', async t => {
  const cancelled = calendar(`${exam}\nSTATUS:cancelled`);
  const { call } = await server(t, [calendar(exam), calendar(), calendar(exam), cancelled, null]);
  const query = { ...examDay, refresh: true };
  assert.equal((await call(query)).changes, null);
  assert.equal((await call(query)).changes[0].type, 'no_longer_listed');
  assert.equal((await call(query)).changes[0].type, 'added');
  assert.equal((await call(query)).changes[0].type, 'cancelled');
  assert.equal((await call(query)).freshness, 'stale');
});

test('Refresh my March exam date. Has it changed? Check again if the update is unreliable.', async t => {
  const invalid = [
    exam.replace('20260331', '20260230'),
    `${exam}\nDTEND;VALUE=DATE:20260332`,
    `${exam}\nRDATE;VALUE=DATE:20260329,20260230`,
    'UID:exam\nDTSTART:20260230T090000Z',
    'UID:exam\nDTSTART:20260223T090000Z\nRRULE:FREQ=WEEKLY;UNTIL=20260230T090000Z',
  ];
  const { call } = await server(t, [
    calendar(exam),
    ...invalid.map(event => calendar(event)),
    calendar(exam.replace('20260331', '20260330')),
  ]);
  const query = { from: '2026-03-01', to: '2026-03-31' };
  const good = await call(query);
  assert.equal(good.freshness, 'fresh');
  for (const event of invalid) {
    const failed = await call({ ...query, refresh: true });
    assert.equal(failed.freshness, 'stale', event);
    assert.deepEqual(failed.events, good.events);
    assert.equal(failed.changes, null);
  }
  const retry = await call(query);
  assert.equal(retry.freshness, 'fresh');
  assert.equal(retry.comparedTo, good.fetchedAt);
  assert.equal(retry.changes[0].before.start, '2026-03-31');
  assert.equal(retry.changes[0].after.start, '2026-03-30');
});

test('When does my all-day March event end and when do my October labs finish in London?', async t => {
  const { call } = await server(t, [
    calendar(
      'UID:lab\nDTSTART;TZID=Europe/London:20261012T100000\nRRULE:FREQ=WEEKLY;UNTIL=20261019T090000Z\nRDATE;TZID=Europe/London:20261026T100000\nDURATION:PT45M',
      'UID:days\nDTSTART;VALUE=DATE:20260329\nDURATION:P1D',
    ),
  ]);
  assert.equal((await call(week)).events[0].end, '2026-03-30');
  const october = await call({ from: '2026-10-01', to: '2026-10-31' });
  assert.deepEqual(
    october.events.map(event => event.end),
    ['2026-10-12T10:45:00+01:00', '2026-10-19T10:45:00+01:00', '2026-10-26T10:45:00+00:00'],
  );
});
