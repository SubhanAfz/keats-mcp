import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import ICAL from 'ical.js';
import { DateTime, Duration } from 'luxon';
import { readTextWithLimit } from './http.js';

const zone = 'Europe/London';
const maxBytes = 5 * 1024 * 1024;
const value = (event, name) => event?.getFirstPropertyValue(name);
const clean = text => text?.replace(/\b(?:https?|webcal):\/\/\S+/gi, '[link]').trim();

// ICAL.js resolves UTC and embedded VTIMEZONE definitions. For bare TZIDs use
// the system IANA database. Floating times belong to the university's zone.
function local(time, property) {
  const tzid = property.getParameter('tzid');
  const date =
    time.zone === ICAL.Timezone.localTimezone || time.isDate
      ? DateTime.fromISO(time.toString(), {
          zone: time.isDate || !tzid || tzid === 'GMT Standard Time' ? zone : tzid,
        }).setZone(zone)
      : DateTime.fromSeconds(time.toUnixTime(), { zone });
  if (!date.isValid) throw Error('Invalid timetable date');
  return date;
}

function validateDates(event) {
  // ICAL.Time silently rolls 30 February into March. Check the original jCal
  // dates before converting them to times or expanding recurrence rules.
  for (const [name, , , ...values] of event.toJSON()[1]) {
    if (!['dtstart', 'dtend', 'recurrence-id', 'rdate', 'exdate', 'rrule'].includes(name)) continue;
    for (const value of values) {
      const date = name === 'rrule' ? value.until : value;
      if (date && !DateTime.fromISO(date.slice(0, 10), { zone: 'utc' }).isValid) {
        throw Error('Invalid timetable date');
      }
    }
  }
}

function dateOf(event, name) {
  const property = event.getFirstProperty(name);
  return property && local(property.getFirstValue(), property);
}

function* dates(event, name) {
  for (const property of event.getAllProperties(name)) {
    for (const time of property.getValues()) yield local(time, property);
  }
}

function* starts(event, through) {
  const property = event.getFirstProperty('dtstart');
  const first = property.getFirstValue();
  yield local(first, property);
  yield* dates(event, 'rdate');
  for (const rule of event.getAllProperties('rrule')) {
    // Compare UTC UNTIL after resolving bare TZIDs, which ICAL.js treats as floating.
    const recurrence = rule.getFirstValue().clone();
    const until = recurrence.until && local(recurrence.until, property);
    recurrence.until = null;
    const iterator = recurrence.iterator(first);
    for (let time = iterator.next(); time; time = iterator.next()) {
      const date = local(time, property);
      if (date.toISODate() > through || (until && date > until)) break;
      yield date;
    }
  }
}

function listing(event, master, start, cancelled) {
  const field = name => clean(value(event, name) ?? value(master, name));
  const description = field('description');
  const allDay = (value(event, 'dtstart') ?? value(event, 'recurrence-id')).isDate;
  const source = event.hasProperty('dtend') || event.hasProperty('duration') ? event : master;
  const end = source && dateOf(source, 'dtend');
  const duration = end
    ? end.diff(dateOf(source, 'dtstart'), allDay ? 'days' : 'seconds')
    : Duration.fromISO(value(source, 'duration')?.toString() ?? (allDay ? 'P1D' : 'PT0S'));
  const format = date => (allDay ? date.toISODate() : date.toISO({ suppressMilliseconds: true }));
  return {
    start: format(start),
    end: format(start.plus(duration)),
    summary: field('summary'),
    location: field('location'),
    description,
    examFormat:
      field('x-exam-format') ||
      description?.match(/^[ \t]*(?:exam )?format[ \t]*:[ \t]*(\S.*)$/im)?.[1].trim(),
    status: cancelled ? 'CANCELLED' : field('status')?.toUpperCase(),
  };
}

function expand(text, through) {
  const calendar = new ICAL.Component(ICAL.parse(text));
  if (calendar.name !== 'vcalendar' || !text.endsWith('END:VCALENDAR')) throw Error('Incomplete calendar');
  const groups = new Map();
  for (const event of calendar.getAllSubcomponents('vevent')) {
    validateDates(event);
    const uid = value(event, 'uid');
    if (!uid) throw Error('Missing UID');
    if (!groups.has(uid)) groups.set(uid, new Map());
    const group = groups.get(uid);
    const key = dateOf(event, 'recurrence-id')?.toMillis() ?? null;
    const current = group.get(key);
    const revision = item => value(item, 'sequence') ?? 0;
    const stamp = item => String(value(item, 'last-modified') ?? value(item, 'dtstamp') ?? '');
    if (
      !current ||
      revision(event) > revision(current) ||
      (revision(event) === revision(current) && stamp(event) >= stamp(current))
    )
      group.set(key, event);
  }

  const events = new Map();
  let count = 0;
  for (const [uid, group] of groups) {
    const master = group.get(null);
    const cancelled =
      value(calendar, 'method')?.toUpperCase() === 'CANCEL' ||
      value(master, 'status')?.toUpperCase() === 'CANCELLED';
    const add = (key, event, start) => {
      const id = createHash('sha256')
        .update(JSON.stringify([uid, key]))
        .digest('hex')
        .slice(0, 24);
      events.set(id, { id, ...listing(event, master, start, cancelled) });
    };
    if (master) {
      const recurring = master.hasProperty('rrule') || master.hasProperty('rdate');
      const excluded = new Set(Array.from(dates(master, 'exdate'), date => date.toMillis()));
      for (const start of starts(master, through)) {
        if (++count > 20000) throw Error('Timetable too large');
        const key = start.toMillis();
        if (!excluded.has(key) && !group.has(key)) add(recurring ? key : null, master, start);
      }
    }
    // Apply exceptions independently so moves into or out of the window survive.
    for (const [key, event] of group) {
      if (key !== null) add(key, event, dateOf(event, 'dtstart') ?? dateOf(event, 'recurrence-id'));
    }
  }
  return events;
}

function select(current, previous, { from, to, module }) {
  const matches = event =>
    event &&
    event.start.slice(0, 10) >= from &&
    event.start.slice(0, 10) <= to &&
    (!module ||
      [event.summary, event.description].some(text => text?.toLowerCase().includes(module.toLowerCase())));
  const events = [...current.values()].filter(matches).sort((a, b) => a.start.localeCompare(b.start));
  if (!previous) return { events, changes: null };
  const changes = [];
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const before = previous.get(id);
    const after = current.get(id);
    if (!(matches(before) || matches(after)) || isDeepStrictEqual(before, after)) continue;
    const type = !after
      ? 'no_longer_listed'
      : after.status === 'CANCELLED' && before?.status !== 'CANCELLED'
        ? 'cancelled'
        : before
          ? 'changed'
          : 'added';
    changes.push({ type, before, after });
  }
  return { events, changes };
}

async function download(secret) {
  const url = new URL(secret.replace(/^webcal:/i, 'https:'));
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid subscription');
  const response = await fetch(url, {
    headers: { 'Accept-Language': 'en-GB' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    cache: 'no-store',
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error('Feed unavailable');
  }
  const text = await readTextWithLimit(response, maxBytes + 1);
  if (Buffer.byteLength(text) > maxBytes) throw Error('Feed too large');
  return text.trim();
}

export function createTimetable(secret) {
  let current;
  let previous;
  let pending;
  let expiresAt = 0;
  return async query => {
    if (query.from > query.to) throw Error('from must be on or before to.');
    let freshness = 'cached';
    try {
      if (pending || query.refresh || Date.now() >= expiresAt) {
        pending ??= download(secret)
          .then(text => {
            const events = expand(text, query.to);
            previous = current;
            current = { text, events, through: query.to, fetchedAt: new Date().toISOString() };
            expiresAt = Date.now() + 5 * 60 * 1000;
          })
          .finally(() => {
            pending = undefined;
          });
        await pending;
        freshness = 'fresh';
      }
    } catch {
      expiresAt = 0;
      freshness = current ? 'stale' : 'unavailable';
    }
    const failed = freshness === 'stale' || freshness === 'unavailable';
    const snapshot = item => item && (item.through >= query.to ? item.events : expand(item.text, query.to));
    try {
      return {
        timeZone: zone,
        freshness,
        fetchedAt: current?.fetchedAt ?? null,
        comparedTo: failed ? null : (previous?.fetchedAt ?? null),
        warning: failed
          ? 'Refresh failed. Changes and cancellations cannot be inferred. Check the server subscription and try again.'
          : undefined,
        ...(current
          ? select(snapshot(current), !failed && snapshot(previous), query)
          : { events: null, changes: null }),
      };
    } catch {
      throw Error('Cannot expand this timetable range. No changes can be inferred.');
    }
  };
}
