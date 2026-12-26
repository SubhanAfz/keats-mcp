import { access } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { Cookie, CookieJar } from 'tough-cookie';
import {
  autoLoginEnabled,
  credentialsFile,
  isLogoutUrl,
  keatsUrl,
  keepAliveConfig,
  origin,
  readOnlyKeatsUrl,
  sessionFile,
} from './config.js';
import { loadCredentials } from './credentials.js';
import {
  isSignInUrl,
  loginLinkSelector,
  loginLinkTextPattern,
  moodleSessionPattern,
  openNoFollow,
  SignedOutError,
  saveSession,
  signedOutTitlePattern,
} from './session.js';

const allowedCookieDomains = new Set(['keats.kcl.ac.uk', '.keats.kcl.ac.uk', '.kcl.ac.uk']);
const allowedKalturaHosts = new Set(['keats.kcl.ac.uk', 'kaf.keats.kcl.ac.uk']);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
export const maxPageHtmlBytes = 10 * 1024 * 1024;
const htmlPrefixBytes = 256 * 1024;
const bodyReadTimeoutMs = 60000;

let jarPromise;
let loginPromise;
let sessionGeneration = 0;
let autoLoginFailed = false;
const pendingSaves = new Set();
let timer;
let refreshing = false;

function toToughCookie(c) {
  if (!c?.name || !c.domain || !allowedCookieDomains.has(c.domain)) return null;
  const sameSite = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : undefined;
  return new Cookie({
    key: c.name,
    value: c.value,
    domain: c.domain.replace(/^\./, ''),
    path: c.path || '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    hostOnly: !c.domain.startsWith('.'),
    expires: c.expires > 0 ? new Date(c.expires * 1000) : 'Infinity',
    ...(['strict', 'lax', 'none'].includes(sameSite) ? { sameSite } : {}),
  });
}

function formatSameSite(sameSite) {
  if (sameSite === 'strict') return 'Strict';
  if (sameSite === 'none') return 'None';
  return 'Lax';
}

async function createJar(cookies) {
  const jar = new CookieJar();
  if (!Array.isArray(cookies)) throw new SignedOutError();
  for (const raw of cookies) {
    const cookie = toToughCookie(raw);
    if (cookie) await jar.setCookie(cookie, origin, { ignoreError: true });
  }
  const stored = await jar.getCookies(origin, { allPaths: true });
  if (!stored.some(cookie => moodleSessionPattern.test(cookie.key))) throw new SignedOutError();
  return jar;
}

export async function cloneJar(sourceJar) {
  const copy = new CookieJar();
  for (const cookie of await sourceJar.getCookies(origin, { allPaths: true })) {
    await copy.setCookie(cookie.clone(), origin, { ignoreError: true });
  }
  return copy;
}

async function readSessionJson() {
  let file;
  try {
    file = await openNoFollow(sessionFile);
    const stat = await file.stat();
    if (!stat.isFile()) throw new SignedOutError();
    return JSON.parse(await file.readFile('utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new SignedOutError();
    if (error instanceof SyntaxError) {
      console.error('Saved KEATS session file is corrupted; treating session as signed out.');
      throw new SignedOutError();
    }
    throw error;
  } finally {
    await file?.close();
  }
}

function sessionJar() {
  if (!jarPromise) {
    jarPromise = readSessionJson()
      .then(createJar)
      .catch(error => {
        jarPromise = undefined;
        throw error;
      });
  }
  return jarPromise;
}

async function saveJar() {
  const jar = await sessionJar();
  const cookies = (await jar.getCookies(origin, { allPaths: true })).map(c => {
    const expiry = c.expiryTime();
    return {
      name: c.key,
      value: c.value,
      domain: c.hostOnly ? c.domain : `.${c.domain}`,
      path: c.path,
      expires: Number.isFinite(expiry) ? expiry / 1000 : -1,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: formatSameSite(c.sameSite),
    };
  });
  await saveSession(cookies, sessionFile);
}

export async function persistSession() {
  if (loginPromise) return;
  const save = saveJar().catch(error => {
    console.error(`Could not save KEATS session: ${error?.message ?? error}`);
  });
  pendingSaves.add(save);
  try {
    await save;
  } finally {
    pendingSaves.delete(save);
  }
}

async function recoverSession(signedOut) {
  let credentials;
  try {
    credentials = await loadCredentials();
  } catch (error) {
    console.error(`KEATS automatic sign-in credentials error: ${error?.message ?? error}`);
    throw error;
  }
  if (!credentials) throw signedOut;
  const failure =
    'Automatic KEATS sign-in failed. Check your saved credentials and authenticator setup, then restart the MCP server, or run npm run login for manual sign-in.';
  if (autoLoginFailed) throw new SignedOutError(failure);

  try {
    await Promise.allSettled(pendingSaves);
    const { autoLogin } = await import('./auto-login.js');
    const jar = await createJar(await autoLogin(credentials));
    jarPromise = Promise.resolve(jar);
    sessionGeneration++;
  } catch (error) {
    autoLoginFailed = true;
    console.error(`KEATS automatic sign-in failed: ${error?.message ?? error}`);
    throw new SignedOutError(failure);
  }
}

export async function withSession(operation) {
  if (loginPromise) await loginPromise;
  const generation = sessionGeneration;
  try {
    return await operation(await sessionJar());
  } catch (error) {
    if (!(error instanceof SignedOutError)) throw error;
    if (!autoLoginEnabled) {
      throw new SignedOutError(
        'Your KEATS session has expired. Run npm run login on the host, then restart the MCP server.',
      );
    }
    if (!loginPromise && generation === sessionGeneration) {
      loginPromise = recoverSession(error).finally(() => {
        loginPromise = undefined;
      });
    }
    if (loginPromise) await loginPromise;
    return operation(await sessionJar());
  }
}

export async function fetchWithHeaderTimeout(url, options = {}, timeoutMs = 120000) {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new DOMException('Request timed out.', 'TimeoutError')),
    timeoutMs,
  );
  timeout.unref?.();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  try {
    return await fetch(url, { ...options, signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function storeResponseCookies(jar, response, urlHref) {
  for (const setCookie of response.headers.getSetCookie()) {
    await jar.setCookie(setCookie, urlHref, { ignoreError: true });
  }
}

async function rejectUnauthorized(response) {
  if (response.status === 401) {
    await response.body?.cancel();
    throw new SignedOutError();
  }
}

export async function followRedirects(
  initialUrl,
  {
    options: initialOptions = {},
    jar,
    timeoutMs = 120000,
    onBeforeFetch,
    onResponse,
    onRedirect,
    missingLocationMessage,
    tooManyMessage,
  },
) {
  let url = initialUrl;
  let options = initialOptions;
  for (let i = 0; i < 8; i++) {
    onBeforeFetch?.(url, options);
    const cookie = jar ? await jar.getCookieString(url.href) : '';
    const headers = cookie ? { ...options.headers, cookie } : options.headers;
    const response = await fetchWithHeaderTimeout(
      url,
      { ...options, ...(headers ? { headers } : {}), redirect: 'manual' },
      timeoutMs,
    );
    if (onResponse) await onResponse(response, url, options);
    if (!redirectStatuses.has(response.status)) {
      if (jar) await storeResponseCookies(jar, response, url.href);
      return response;
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error(missingLocationMessage);
    const next = new URL(location, url);
    const transition = await onRedirect(next, response, url, options);
    if (jar) await storeResponseCookies(jar, response, url.href);
    url = transition.url;
    if (transition.options) options = transition.options;
  }
  throw new Error(tooManyMessage);
}

export async function requestWithJar(initialUrl, options, jar) {
  return followRedirects(initialUrl, {
    options,
    jar,
    missingLocationMessage: 'KEATS returned a redirect without a destination.',
    tooManyMessage: 'Too many redirects from KEATS.',
    onResponse: rejectUnauthorized,
    onRedirect(next, _response, _url, currentOptions) {
      if (isLogoutUrl(next)) {
        throw new Error('State-changing or logout KEATS URLs are not supported.');
      }
      if (isSignInUrl(next)) throw new SignedOutError();
      let validated;
      try {
        validated = keatsUrl(next);
      } catch {
        throw new Error('KEATS redirected to another site.');
      }
      if (currentOptions.method && currentOptions.method !== 'GET') throw new SignedOutError();
      return { url: validated };
    },
  });
}

export async function requestFile(value, { signal } = {}) {
  const target = readOnlyKeatsUrl(value);
  return withSession(async jar => {
    const response = await requestWithJar(target, signal ? { signal } : {}, jar);
    const contentType = response.headers.get('content-type') || '';
    if (response.ok && /^(text\/html|application\/xhtml\+xml)/i.test(contentType)) {
      if (target.pathname === '/mod/resource/view.php') {
        const { links } = await readPageResponse(response);
        return { links };
      }
      if (isSignedOutHtml(cheerio.load(await readTextWithLimit(response, htmlPrefixBytes)))) {
        throw new SignedOutError();
      }
      return { links: [] };
    }
    return { response };
  });
}

export async function readTextWithLimit(response, maxBytes, timeoutMs = bodyReadTimeoutMs) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let length = 0;
  try {
    while (length < maxBytes) {
      let idleTimer;
      let result;
      try {
        result = await Promise.race([
          reader.read(),
          new Promise((_resolve, reject) => {
            idleTimer = setTimeout(() => {
              reject(new DOMException('Response body read timed out.', 'TimeoutError'));
            }, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(idleTimer);
      }
      const { value, done } = result;
      if (done) break;
      const slice = value.byteLength > maxBytes - length ? value.subarray(0, maxBytes - length) : value;
      chunks.push(slice);
      length += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

function assertKalturaLaunchUrl(url) {
  const valid =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    allowedKalturaHosts.has(url.hostname);
  if (!valid) throw new Error('Kaltura launch redirected to an unsupported site.');
}

// This is used only for the signed Kaltura LTI handshake. Cookies remain domain-scoped.
export async function requestKalturaLaunch(value, initialOptions = {}, jar) {
  if (!jar) throw new Error('A CookieJar is required for Kaltura launch requests.');
  return followRedirects(new URL(value), {
    options: initialOptions,
    jar,
    timeoutMs: 30000,
    missingLocationMessage: 'Kaltura launch returned an incomplete redirect.',
    tooManyMessage: 'Too many redirects during Kaltura sign-in.',
    onBeforeFetch(url) {
      assertKalturaLaunchUrl(url);
    },
    onResponse: rejectUnauthorized,
    onRedirect(next, response, url, options) {
      if (isLogoutUrl(next)) {
        throw new Error('State-changing or logout KEATS URLs are not supported.');
      }
      if (isSignInUrl(next)) throw new SignedOutError();
      const crossSitePost =
        (response.status === 307 || response.status === 308) &&
        options.method === 'POST' &&
        next.origin !== url.origin;
      if (crossSitePost) throw new Error('Kaltura launch refused a cross-site form redirect.');
      const nextOptions = [301, 302, 303].includes(response.status)
        ? { method: 'GET', ...(options.signal ? { signal: options.signal } : {}) }
        : options;
      return { url: next, options: nextOptions };
    },
  });
}

export function isSignedOutHtml($) {
  return (
    signedOutTitlePattern.test($('title').text()) ||
    $(loginLinkSelector)
      .toArray()
      .some(a => loginLinkTextPattern.test($(a).text()))
  );
}

function extractLinks($, root, baseUrl) {
  return root
    .find('a[href]')
    .toArray()
    .flatMap(a => {
      try {
        const href = $(a).attr('href');
        if (!href) return [];
        const text = ($(a).text().trim() || $(a).attr('aria-label') || '').replace(/\s+/g, ' ').trim();
        const parsed = new URL(href, baseUrl);
        if (!text || !['http:', 'https:'].includes(parsed.protocol)) return [];
        if (isLogoutUrl(parsed)) return [];
        if (parsed.origin === origin && parsed.searchParams.has('sesskey')) {
          parsed.searchParams.delete('sesskey');
        }
        return [{ text, url: parsed.href }];
      } catch {
        return [];
      }
    })
    .slice(0, 500);
}

async function loadPage(target, jar, { signal, ...options } = {}) {
  const response = await requestWithJar(target, signal ? { signal } : {}, jar);
  return readPageResponse(response, options);
}

async function readPageResponse(response, { includeSessionKey = false, persist = true } = {}) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`KEATS returned HTTP ${response.status}.`);
  }
  if (!/html/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('This link is a file; use download_file instead.');
  }
  const html = await readTextWithLimit(response, maxPageHtmlBytes);
  const $ = cheerio.load(html);
  if (isSignInUrl(response.url) || isSignedOutHtml($)) throw new SignedOutError();
  const main = $('[role="main"], main, #region-main').first();
  const root = main.length ? main : $('body');
  const links = extractLinks($, root, response.url);
  root.find('script, style, noscript').remove();
  const text = root
    .text()
    .split('\n')
    .map(line => line.trim().replace(/[\t ]+/g, ' '))
    .filter(Boolean)
    .join('\n')
    .slice(0, 50000);
  if (persist) await persistSession();
  const sesskey = includeSessionKey ? html.match(/"sesskey"\s*:\s*"([^"]+)"/)?.[1] : undefined;
  return {
    title: $('title').text(),
    url: response.url,
    text,
    links,
    ...(includeSessionKey ? { sesskey } : {}),
  };
}

export async function readPage(value, { signal } = {}) {
  const target = readOnlyKeatsUrl(value);
  return withSession(jar => loadPage(target, jar, { signal }));
}

export async function listCourses({ signal } = {}) {
  return withSession(jar => loadCourses(jar, signal));
}

async function fetchEnrolledCourses(sesskey, jar, signal) {
  const url = new URL('/lib/ajax/service.php', origin);
  url.searchParams.set('sesskey', sesskey);
  url.searchParams.set('info', 'core_course_get_enrolled_courses_by_timeline_classification');
  const payload = [
    {
      index: 0,
      methodname: 'core_course_get_enrolled_courses_by_timeline_classification',
      args: {
        offset: 0,
        limit: 0,
        classification: 'all',
        sort: 'fullname',
        customfieldname: '',
        customfieldvalue: '',
      },
    },
  ];
  const response = await requestWithJar(
    url,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    },
    jar,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Course overview failed (HTTP ${response.status}).`);
  }
  const bodyText = await readTextWithLimit(response, maxPageHtmlBytes);
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    if (isSignedOutHtml(cheerio.load(bodyText))) throw new SignedOutError();
    throw new Error('KEATS could not load your course overview. Your session may have expired.');
  }
  const entry = Array.isArray(data) ? data[0] : data;
  const errorCode = entry?.exception?.errorcode;
  if (['invalidsesskey', 'requireloginerror', 'servicerequireslogin'].includes(errorCode)) {
    throw new SignedOutError();
  }
  if (!entry || entry.error || !Array.isArray(entry.data?.courses)) {
    throw new Error('KEATS could not load your course overview. Your session may have expired.');
  }
  return entry.data.courses.map(c => ({
    id: c.id,
    name: c.fullname,
    shortname: c.shortname,
    url: new URL(`/course/view.php?id=${c.id}`, origin).href,
  }));
}

async function loadCourses(jar, signal) {
  const { sesskey, ...result } = await loadPage(keatsUrl('/my/courses.php'), jar, {
    includeSessionKey: true,
    persist: false,
    signal,
  });
  if (!sesskey) throw new Error('Could not find the Moodle session key for the course overview.');
  const courses = await fetchEnrolledCourses(sesskey, jar, signal);
  const existing = new Set(result.links.map(link => link.url));
  const extraLinks = courses
    .filter(course => !existing.has(course.url))
    .map(course => ({ text: course.name, url: course.url }));
  await persistSession();
  return { ...result, courses, links: [...result.links, ...extraLinks] };
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function canStartKeepAlive() {
  return (await fileExists(sessionFile)) || (autoLoginEnabled && (await fileExists(credentialsFile)));
}

export async function startSessionRefresh() {
  const config = keepAliveConfig();
  if (!config) return;
  const { url, intervalMs } = config;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      if (!(await canStartKeepAlive())) return;
      await withSession(jar => loadPage(url, jar, { signal: AbortSignal.timeout(120000) }));
    } catch (error) {
      if (!(error instanceof SignedOutError)) {
        console.error(`KEATS keep-alive failed: ${error?.message ?? error}`);
      }
    } finally {
      refreshing = false;
    }
  }
  if (!timer) {
    timer = setInterval(refresh, intervalMs);
    timer.unref();
  }
  await refresh();
}
