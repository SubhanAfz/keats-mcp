import { readFile, access } from 'node:fs/promises';
import { Cookie, CookieJar } from 'tough-cookie';
import * as cheerio from 'cheerio';
import { autoLogin } from './auto-login.js';
import { loadCredentials } from './credentials.js';
import { autoLoginEnabled, credentialsFile, origin, sessionFile, keatsUrl, keepAliveConfig } from './config.js';
import { isSignInUrl, saveSession, SignedOutError } from './session.js';

let jarPromise;
let loginPromise;
let sessionGeneration = 0;
let autoLoginFailed = false;
const pendingSaves = new Set();
let timer;
let refreshing = false;

async function createJar(cookies) {
  const jar = new CookieJar();
  if (!Array.isArray(cookies)) throw new SignedOutError();
  for (const c of cookies) {
    if (!c.name || !c.domain || !(c.domain === 'keats.kcl.ac.uk' || c.domain === '.keats.kcl.ac.uk' || c.domain === '.kcl.ac.uk')) continue;
    const cookie = new Cookie({ key: c.name, value: c.value, domain: c.domain.replace(/^\./, ''), path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly, hostOnly: !c.domain.startsWith('.'), expires: c.expires > 0 ? new Date(c.expires * 1000) : 'Infinity' });
    await jar.setCookie(cookie, origin, { ignoreError: true });
  }
  if (!(await jar.getCookies(origin)).some(cookie => /^MoodleSession/i.test(cookie.key))) throw new SignedOutError();
  return jar;
}

async function sessionJar() {
  if (!jarPromise) jarPromise = (async () => {
    try { return await createJar(JSON.parse(await readFile(sessionFile, 'utf8'))); }
    catch (error) { if (error.code === 'ENOENT') throw new SignedOutError(); throw error; }
  })().catch(error => { jarPromise = undefined; throw error; });
  return jarPromise;
}

async function saveJar() {
  const cookies = (await (await sessionJar()).getCookies(origin)).map(c => ({ name: c.key, value: c.value, domain: c.hostOnly ? c.domain : `.${c.domain}`, path: c.path, expires: c.expires === 'Infinity' ? -1 : c.expires.getTime() / 1000, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'none' ? 'None' : 'Lax' }));
  await saveSession({ cookies: async () => cookies }, origin, sessionFile);
}

export async function persistSession() {
  if (loginPromise) return;
  const save = saveJar();
  pendingSaves.add(save);
  try { await save; } finally { pendingSaves.delete(save); }
}

async function recoverSession(signedOut) {
  const credentials = await loadCredentials();
  if (!credentials) throw signedOut;
  const failure = 'Automatic KEATS sign-in failed. Check your saved credentials and authenticator setup, then restart the MCP server, or run npm run login for manual sign-in.';
  if (autoLoginFailed) throw new SignedOutError(failure);

  try {
    await Promise.allSettled(pendingSaves);
    const jar = await createJar(await autoLogin(credentials));
    jarPromise = Promise.resolve(jar);
    sessionGeneration++;
  } catch {
    autoLoginFailed = true;
    throw new SignedOutError(failure);
  }
}

async function withSession(operation) {
  if (loginPromise) await loginPromise;
  const generation = sessionGeneration;
  try { return await operation(await sessionJar()); }
  catch (error) {
    if (!(error instanceof SignedOutError)) throw error;
    if (!autoLoginEnabled) throw new SignedOutError('Your KEATS session has expired. Run npm run login on the host, then restart the MCP server.');
    if (!loginPromise && generation === sessionGeneration) {
      loginPromise = recoverSession(error).finally(() => { loginPromise = undefined; });
    }
    if (loginPromise) await loginPromise;
    return operation(await sessionJar());
  }
}

export async function requestKeats(value, options = {}) {
  const url = keatsUrl(value);
  return withSession(jar => requestWithJar(url, options, jar));
}

export async function requestFile(value) {
  const target = keatsUrl(value);
  return withSession(async jar => {
    const response = await requestWithJar(target, {}, jar);
    if (response.ok && /^(text\/html|application\/xhtml\+xml)/i.test(response.headers.get('content-type') || '')) {
      if (isSignedOutHtml(cheerio.load(await readHtmlPrefix(response)))) throw new SignedOutError();
      return null;
    }
    return response;
  });
}

async function readHtmlPrefix(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const prefix = Buffer.alloc(256 * 1024);
  let length = 0;
  try {
    while (length < prefix.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const bytes = value.subarray(0, prefix.length - length);
      prefix.set(bytes, length);
      length += bytes.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  return prefix.toString('utf8', 0, length);
}

async function requestWithJar(url, options, jar) {
  for (let i = 0; i < 8; i++) {
    const cookie = await jar.getCookieString(url.href);
    const response = await fetch(url, { ...options, headers: { ...options.headers, cookie }, redirect: 'manual', signal: AbortSignal.timeout(120000) });
    for (const setCookie of response.headers.getSetCookie()) await jar.setCookie(setCookie, url.href, { ignoreError: true });
    if (response.status === 401) {
      await response.body?.cancel();
      throw new SignedOutError();
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('KEATS returned a redirect without a destination.');
      const next = new URL(location, url);
      if (isSignInUrl(next)) throw new SignedOutError();
      try { url = keatsUrl(next); } catch { throw new Error('KEATS redirected to another site.'); }
      if (options.method && options.method !== 'GET') throw new SignedOutError();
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

function isSignedOutHtml($) {
  return /log in to (keats|moodle)/i.test($('title').text()) ||
    $('a[href*="/login/index.php"]').toArray().some(a => /^log\s*in$/i.test($(a).text().trim()));
}

async function loadPage(target, jar, includeSessionKey = false) {
  const response = await requestWithJar(target, {}, jar);
  if (!response.ok) throw new Error(`KEATS returned HTTP ${response.status}.`);
  if (!/html/i.test(response.headers.get('content-type') || '')) throw new Error('This link is a file; use download_file instead.');
  const html = await response.text();
  const $ = cheerio.load(html);
  if (isSignInUrl(response.url) || isSignedOutHtml($)) throw new SignedOutError();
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

export async function readPage(value) {
  const target = keatsUrl(value);
  return withSession(jar => loadPage(target, jar));
}

export async function listCourses() {
  return withSession(loadCourses);
}

async function loadCourses(jar) {
  const page = await loadPage(keatsUrl('/my/courses.php'), jar, true);
  const { sesskey, ...result } = page;
  if (!sesskey) throw new Error('Could not find the Moodle session key for the course overview.');
  const url = new URL('/lib/ajax/service.php', origin);
  url.searchParams.set('sesskey', sesskey);
  url.searchParams.set('info', 'core_course_get_enrolled_courses_by_timeline_classification');
  const response = await requestWithJar(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([{ index: 0, methodname: 'core_course_get_enrolled_courses_by_timeline_classification', args: { offset: 0, limit: 0, classification: 'all', sort: 'fullname', customfieldname: '', customfieldvalue: '' } }]) }, jar);
  if (!response.ok) throw new Error(`Course overview failed (HTTP ${response.status}).`);
  const data = await response.json();
  if (['invalidsesskey', 'requireloginerror', 'servicerequireslogin'].includes(data[0]?.exception?.errorcode)) throw new SignedOutError();
  if (data[0]?.error || !Array.isArray(data[0]?.data?.courses)) throw new Error('KEATS could not load your course overview. Your session may have expired.');
  result.courses = data[0].data.courses.map(c => ({ id: c.id, name: c.fullname, shortname: c.shortname, url: new URL(`/course/view.php?id=${c.id}`, origin).href }));
  const existing = new Set(result.links.map(link => link.url));
  result.links.push(...result.courses.filter(course => !existing.has(course.url)).map(course => ({ text: course.name, url: course.url })));
  await persistSession();
  return result;
}

export async function startSessionRefresh() {
  const config = keepAliveConfig();
  if (!config) return;
  const { url, intervalMs } = config;
  try { await access(sessionFile); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!autoLoginEnabled) return;
    try { await access(credentialsFile); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  }
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try { await withSession(jar => loadPage(url, jar)); }
    catch { /* Sign-in may be required. */ }
    finally { refreshing = false; }
  }
  if (!timer) { timer = setInterval(refresh, intervalMs); timer.unref(); }
  await refresh();
}
