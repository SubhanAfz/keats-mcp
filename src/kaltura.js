import * as cheerio from 'cheerio';
import { keatsUrl } from './config.js';
import {
  cloneJar,
  fetchWithHeaderTimeout,
  followRedirects,
  isSignedOutHtml,
  maxPageHtmlBytes,
  readTextWithLimit,
  requestKalturaLaunch,
  requestWithJar,
  withSession,
} from './http.js';
import { isSignInUrl, SignedOutError } from './session.js';

const kalturaHost = 'https://kaf.keats.kcl.ac.uk';
const ltiSteps = [
  {
    path: '/hosted/index/oidc-init',
    fields: ['iss', 'target_link_uri', 'login_hint', 'lti_message_hint', 'client_id', 'lti_deployment_id'],
  },
  {
    path: '/hosted/index/oauth2-launch',
    fields: ['id_token', 'state'],
  },
];

export function trustedVideoUrl(value, base) {
  const url = new URL(value, base);
  const trustedHost = url.hostname === 'kaltura.com' || url.hostname.endsWith('.kaltura.com');
  const valid = url.protocol === 'https:' && !url.username && !url.password && !url.port && trustedHost;
  if (!valid) {
    throw new Error('Kaltura returned an unsupported video host.');
  }
  return url;
}

export function selectVideoSource(sources) {
  return sources?.find(
    s =>
      s.format === 'url' && s.url && (!s.drm || (Array.isArray(s.drm) && s.drm.length === 0)) && !s.drmScheme,
  );
}

async function getHtml(response) {
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok || !/text\/html/i.test(contentType)) {
    await response.body?.cancel();
    throw new Error('Could not open the Kaltura recording. Your session may have expired.');
  }
  return readTextWithLimit(response, maxPageHtmlBytes);
}

export function extractPlayer(html) {
  const config = html.match(/var\s+config\s*=\s*(\{.*?\})\s*;\s*if\s*\(window\.KMS_GLOBAL/s);
  const entry = html.match(/kalturaPlayer\.loadMedia\(\s*\{\s*entryId\s*:\s*["']([\w-]+)["']/);
  if (!config || !entry) {
    throw new Error('Kaltura did not provide a supported player for this recording.');
  }
  let provider;
  try {
    provider = JSON.parse(config[1]).provider;
  } catch {
    throw new Error('Kaltura returned an invalid player configuration.');
  }
  if (!provider?.ks || !/^\d+$/.test(String(provider.partnerId))) {
    throw new Error('Kaltura did not provide access to this recording.');
  }
  return { entryId: entry[1], partnerId: String(provider.partnerId), ks: provider.ks };
}

async function extractLaunchUrl(url, jar, signal) {
  const page = await requestWithJar(url, signal ? { signal } : {}, jar);
  const main = cheerio.load(await getHtml(page));
  if (isSignInUrl(page.url) || isSignedOutHtml(main)) throw new SignedOutError();
  const iframe = main('iframe[src*="/mod/kalvidres/lti_launch.php"]').first().attr('src');
  if (!iframe) throw new Error('The KEATS recording page did not contain a Kaltura launch link.');
  const launch = keatsUrl(new URL(iframe, page.url));
  if (launch.pathname !== '/mod/kalvidres/lti_launch.php') {
    throw new Error('Invalid Kaltura launch link.');
  }
  return launch;
}

function buildLtiFormRequest(html, responseUrl, step) {
  const $ = cheerio.load(html);
  const forms = $('form');
  const form = forms.first();
  const action = new URL(form.attr('action') || '', responseUrl);
  const validForm =
    forms.length === 1 &&
    (form.attr('method') || '').toLowerCase() === 'post' &&
    action.origin === kalturaHost &&
    action.pathname === step.path;
  if (!validForm) throw new Error('Kaltura sign-in returned an unexpected form.');

  const body = new URLSearchParams();
  for (const input of form.find('input[name]').toArray()) {
    const name = $(input).attr('name');
    if (name) body.append(name, $(input).attr('value') || '');
  }
  const fieldsMatch =
    body.size === step.fields.length && step.fields.every(field => body.getAll(field).length === 1);
  if (!fieldsMatch) throw new Error('Kaltura sign-in returned unexpected fields.');
  return { action, body };
}

async function completeLtiHandshake(launch, jar, signal) {
  const launchJar = await cloneJar(jar);
  let response = await requestKalturaLaunch(launch.href, signal ? { signal } : {}, launchJar);
  let html = await getHtml(response);
  for (const step of ltiSteps) {
    const { action, body } = buildLtiFormRequest(html, response.url, step);
    response = await requestKalturaLaunch(
      action.href,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        ...(signal ? { signal } : {}),
      },
      launchJar,
    );
    html = await getHtml(response);
  }
  // Kaltura uses a static redirect after checking whether cookies are enabled.
  const redirect = html.match(/window\.location\.href\s*=\s*("(?:[^"\\]|\\.)*")/);
  if (!redirect) return html;
  let target;
  try {
    target = new URL(JSON.parse(redirect[1]), response.url);
  } catch {
    throw new Error('Kaltura returned an invalid player link.');
  }
  if (target.origin !== kalturaHost || !target.pathname.startsWith('/browseandembed/index/media-redirect/')) {
    throw new Error('Kaltura returned an unsupported player link.');
  }
  return getHtml(await requestKalturaLaunch(target.href, signal ? { signal } : {}, launchJar));
}

async function fetchPlaybackSource(player, signal) {
  const api = await fetchWithHeaderTimeout(
    'https://www.kaltura.com/api_v3/service/baseentry/action/getPlaybackContext',
    {
      method: 'POST',
      body: new URLSearchParams({
        format: '1',
        entryId: player.entryId,
        ks: player.ks,
        'contextDataParams:objectType': 'KalturaContextDataParams',
        'contextDataParams:flavorTags': 'all',
      }),
      redirect: 'error',
      ...(signal ? { signal } : {}),
    },
    30000,
  );
  if (!api.ok) {
    await api.body?.cancel();
    throw new Error(`Kaltura playback request failed (HTTP ${api.status}).`);
  }
  let data;
  try {
    data = JSON.parse(await readTextWithLimit(api, maxPageHtmlBytes, 30000));
  } catch {
    throw new Error('Kaltura returned an invalid playback response.');
  }
  if (data.objectType !== 'KalturaPlaybackContext') {
    throw new Error('Kaltura did not grant access to this recording.');
  }
  const source = selectVideoSource(data.sources);
  if (!source) throw new Error('This recording has no supported unencrypted MP4 stream.');
  return source;
}

async function fetchMediaStream(sourceUrl, entryId, signal) {
  const result = await followRedirects(trustedVideoUrl(sourceUrl), {
    options: signal ? { signal } : {},
    timeoutMs: 120000,
    missingLocationMessage: 'Kaltura returned an incomplete video redirect.',
    tooManyMessage: 'Too many redirects while downloading the Kaltura video.',
    onRedirect(next, _response, url) {
      return { url: trustedVideoUrl(next, url) };
    },
  });
  const contentType = result.headers.get('content-type') || '';
  if (!result.ok || !/^video\/mp4(?:;|$)/i.test(contentType)) {
    await result.body?.cancel();
    throw new Error('Kaltura did not return a supported MP4 video.');
  }
  return { response: result, filename: `kaltura-${entryId}.mp4` };
}

export async function resolveKaltura(value, { signal } = {}) {
  const url = keatsUrl(value);
  if (url.pathname !== '/mod/kalvidres/view.php') {
    throw new Error('This is not a supported KEATS Kaltura recording link.');
  }
  const html = await withSession(async jar => {
    const launch = await extractLaunchUrl(url, jar, signal);
    return completeLtiHandshake(launch, jar, signal);
  });
  const player = extractPlayer(html);
  const source = await fetchPlaybackSource(player, signal);
  return fetchMediaStream(source.url, player.entryId, signal);
}
