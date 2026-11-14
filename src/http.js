import { readFile, access } from 'node:fs/promises';
import { Cookie, CookieJar } from 'tough-cookie';
import * as cheerio from 'cheerio';
import { origin, sessionFile, keatsUrl } from './config.js';
import { saveSession } from './session.js';

let jarPromise;
let timer;
let refreshing = false;
const loginError = 'You are not signed in to KEATS, or your session has expired. Run npm run login.';

async function sessionJar() {
  if (!jarPromise) jarPromise = (async () => {
    const jar = new CookieJar();
    let cookies;
    try { cookies = JSON.parse(await readFile(sessionFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw new Error(loginError); throw error; }
    if (!Array.isArray(cookies) || !cookies.some(c => /^MoodleSession/i.test(c.name))) throw new Error(loginError);
    for (const c of cookies) {
      if (!c.name || !c.domain || !(c.domain === 'keats.kcl.ac.uk' || c.domain === '.keats.kcl.ac.uk' || c.domain === '.kcl.ac.uk')) continue;
      const cookie = new Cookie({ key: c.name, value: c.value, domain: c.domain.replace(/^\./, ''), path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly, hostOnly: !c.domain.startsWith('.'), expires: c.expires > 0 ? new Date(c.expires * 1000) : 'Infinity' });
      await jar.setCookie(cookie, origin, { ignoreError: true });
    }
    return jar;
  })().catch(error => { jarPromise = undefined; throw error; });
  return jarPromise;
}

export async function persistSession() {
  const cookies = (await (await sessionJar()).getCookies(origin)).map(c => ({ name: c.key, value: c.value, domain: c.hostOnly ? c.domain : `.${c.domain}`, path: c.path, expires: c.expires === 'Infinity' ? -1 : c.expires.getTime() / 1000, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'none' ? 'None' : 'Lax' }));
  await saveSession({ cookies: async () => cookies }, origin, sessionFile);
}

export async function requestKeats(value, options = {}) {
  let url = keatsUrl(value);
  const jar = await sessionJar();
  for (let i = 0; i < 8; i++) {
    const cookie = await jar.getCookieString(url.href);
    const response = await fetch(url, { ...options, headers: { ...options.headers, cookie }, redirect: 'manual', signal: AbortSignal.timeout(120000) });
    for (const setCookie of response.headers.getSetCookie()) await jar.setCookie(setCookie, url.href, { ignoreError: true });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('KEATS returned a redirect without a destination.');
      if (options.method && options.method !== 'GET') throw new Error(loginError);
      try { url = keatsUrl(new URL(location, url).href); } catch { throw new Error('KEATS redirected to sign-in or another site. The session may have expired.'); }
      if (url.pathname.startsWith('/login/')) throw new Error(loginError);
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects from KEATS.');
}

// This is used only for the signed Kaltura LTI handshake. Cookies remain domain-scoped.
export async function requestKalturaLaunch(value, options = {}) {
  let url = new URL(value);
  const jar = await sessionJar();
  for (let i = 0; i < 8; i++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !['keats.kcl.ac.uk', 'kaf.keats.kcl.ac.uk'].includes(url.hostname)) throw new Error('Kaltura launch redirected to an unsupported site.');
    const cookie = await jar.getCookieString(url.href);
    const response = await fetch(url, { ...options, headers: { ...options.headers, cookie }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    for (const value of response.headers.getSetCookie()) await jar.setCookie(value, url.href, { ignoreError: true });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Kaltura launch returned an incomplete redirect.');
      const next = new URL(location, url);
      if ((response.status === 307 || response.status === 308) && options.method === 'POST' && next.origin !== url.origin) throw new Error('Kaltura launch refused a cross-site form redirect.');
      url = next;
      if ([301, 302, 303].includes(response.status)) options = { method: 'GET' };
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects during Kaltura sign-in.');
}

async function loadPage(value, includeSessionKey = false) {
  const target = keatsUrl(value);
  const response = await requestKeats(target);
  if (!response.ok) throw new Error(`KEATS returned HTTP ${response.status}.`);
  if (!/html/i.test(response.headers.get('content-type') || '')) throw new Error('This link is a file; use download_file instead.');
  const html = await response.text();
  const $ = cheerio.load(html);
  const signedOut = $('a[href*="/login/index.php"]').toArray().some(a => /^log\s*in$/i.test($(a).text().trim()));
  if (new URL(response.url).pathname.startsWith('/login/') || signedOut || /log in to (keats|moodle)/i.test($('title').text())) throw new Error(loginError);
  const main = $('[role="main"], main, #region-main').first();
  const root = main.length ? main : $('body');
  const links = root.find('a[href]').toArray().flatMap(a => {
    try {
      const text = ($(a).text() || $(a).attr('aria-label') || '').replace(/\s+/g, ' ').trim();
      const url = new URL($(a).attr('href'), response.url).href;
      return text && /^https?:/.test(url) ? [{ text, url }] : [];
    } catch { return []; }
  }).slice(0, 500);
  root.find('script, style, noscript').remove();
  const text = root.text().replace(/\s*\n\s*/g, '\n').replace(/[\t ]+/g, ' ').trim().slice(0, 50000);
  await persistSession();
  return { title: $('title').text(), url: response.url, text, links, ...(includeSessionKey ? { sesskey: (html.match(/"sesskey"\s*:\s*"([^"]+)"/) || [])[1] } : {}) };
}

export async function readPage(value) { return loadPage(value); }

export async function listCourses() {
  const page = await loadPage('/my/courses.php', true);
  const { sesskey, ...result } = page;
  if (!sesskey) throw new Error('Could not find the Moodle session key for the course overview.');
  const url = new URL('/lib/ajax/service.php', origin);
  url.searchParams.set('sesskey', sesskey);
  url.searchParams.set('info', 'core_course_get_enrolled_courses_by_timeline_classification');
  const response = await requestKeats(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([{ index: 0, methodname: 'core_course_get_enrolled_courses_by_timeline_classification', args: { offset: 0, limit: 0, classification: 'all', sort: 'fullname', customfieldname: '', customfieldvalue: '' } }]) });
  if (!response.ok) throw new Error(`Course overview failed (HTTP ${response.status}).`);
  const data = await response.json();
  if (data[0]?.error || !Array.isArray(data[0]?.data?.courses)) throw new Error('KEATS could not load your course overview. Your session may have expired.');
  result.courses = data[0].data.courses.map(c => ({ id: c.id, name: c.fullname, shortname: c.shortname, url: new URL(`/course/view.php?id=${c.id}`, origin).href }));
  const existing = new Set(result.links.map(link => link.url));
  result.links.push(...result.courses.filter(course => !existing.has(course.url)).map(course => ({ text: course.name, url: course.url })));
  await persistSession();
  return result;
}

export async function startSessionRefresh() {
  try { await access(sessionFile); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  async function refresh() { if (refreshing) return; refreshing = true; try { await readPage('/my/'); } catch { /* Sign-in may be required. */ } finally { refreshing = false; } }
  if (!timer) { timer = setInterval(() => void refresh(), 15 * 60 * 1000); timer.unref(); }
  void refresh();
}
