import * as cheerio from 'cheerio';
import { keatsUrl } from './config.js';
import { requestKeats, requestKalturaLaunch } from './http.js';

export function trustedVideoUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(url.hostname === 'kaltura.com' || url.hostname.endsWith('.kaltura.com'))) throw new Error('Kaltura returned an unsupported video host.');
  return url;
}

export function selectVideoSource(sources) {
  return sources?.find(s => s.format === 'url' && s.url && (!s.drm || (Array.isArray(s.drm) && s.drm.length === 0)) && !s.drmScheme);
}

async function getHtml(response) {
  if (!response.ok || !/text\/html/i.test(response.headers.get('content-type') || '')) throw new Error('Could not open the Kaltura recording. Your session may have expired.');
  return response.text();
}

export function extractPlayer(html) {
  const config = html.match(/var\s+config\s*=\s*(\{.*?\})\s*;\s*if\s*\(window\.KMS_GLOBAL/s);
  const entry = html.match(/kalturaPlayer\.loadMedia\(\s*\{\s*entryId\s*:\s*["']([\w-]+)["']/);
  if (!config || !entry) throw new Error('Kaltura did not provide a supported player for this recording.');
  let provider;
  try { provider = JSON.parse(config[1]).provider; } catch { throw new Error('Kaltura returned an invalid player configuration.'); }
  if (!provider?.ks || !/^\d+$/.test(String(provider.partnerId))) throw new Error('Kaltura did not provide access to this recording.');
  return { entryId: entry[1], partnerId: String(provider.partnerId), ks: provider.ks };
}

export async function resolveKaltura(value) {
  const url = keatsUrl(value);
  if (url.pathname !== '/mod/kalvidres/view.php') throw new Error('This is not a supported KEATS Kaltura recording link.');
  const page = await requestKeats(url);
  const main = cheerio.load(await getHtml(page));
  const iframe = main('iframe[src*="/mod/kalvidres/lti_launch.php"]').first().attr('src');
  if (!iframe) throw new Error('The KEATS recording page did not contain a Kaltura launch link.');
  const launch = keatsUrl(new URL(iframe, page.url));
  if (launch.pathname !== '/mod/kalvidres/lti_launch.php') throw new Error('Invalid Kaltura launch link.');
  let response = await requestKalturaLaunch(launch.href);
  let html = await getHtml(response);
  const expected = [
    { path: '/hosted/index/oidc-init', fields: ['iss', 'target_link_uri', 'login_hint', 'lti_message_hint', 'client_id', 'lti_deployment_id'] },
    { path: '/hosted/index/oauth2-launch', fields: ['id_token', 'state'] },
  ];
  for (const step of expected) {
    const $ = cheerio.load(html);
    const form = $('form').first();
    const action = new URL(form.attr('action') || '', response.url);
    if ($('form').length !== 1 || (form.attr('method') || '').toLowerCase() !== 'post' || action.origin !== 'https://kaf.keats.kcl.ac.uk' || action.pathname !== step.path) throw new Error('Kaltura sign-in returned an unexpected form.');
    const inputs = form.find('input[name]').toArray();
    const names = inputs.map(input => $(input).attr('name'));
    if (names.length !== step.fields.length || step.fields.some(name => names.filter(n => n === name).length !== 1)) throw new Error('Kaltura sign-in returned unexpected fields.');
    const body = new URLSearchParams();
    for (const input of inputs) body.append($(input).attr('name'), $(input).attr('value') || '');
    response = await requestKalturaLaunch(action.href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    html = await getHtml(response);
  }
  // Kaltura uses a static redirect after checking whether cookies are enabled.
  const redirect = html.match(/window\.location\.href\s*=\s*("(?:[^"\\]|\\.)*")/);
  if (redirect) {
    let target;
    try { target = new URL(JSON.parse(redirect[1]), response.url); } catch { throw new Error('Kaltura returned an invalid player link.'); }
    if (target.origin !== 'https://kaf.keats.kcl.ac.uk' || !target.pathname.startsWith('/browseandembed/index/media-redirect/')) throw new Error('Kaltura returned an unsupported player link.');
    response = await requestKalturaLaunch(target.href);
    html = await getHtml(response);
  }
  const player = extractPlayer(html);
  const api = await fetch('https://www.kaltura.com/api_v3/service/baseentry/action/getPlaybackContext', {
    method: 'POST',
    body: new URLSearchParams({ format: '1', entryId: player.entryId, ks: player.ks, 'contextDataParams:objectType': 'KalturaContextDataParams', 'contextDataParams:flavorTags': 'all' }),
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!api.ok) throw new Error(`Kaltura playback request failed (HTTP ${api.status}).`);
  const data = await api.json();
  if (data.objectType !== 'KalturaPlaybackContext') throw new Error('Kaltura did not grant access to this recording.');
  const source = selectVideoSource(data.sources);
  if (!source) throw new Error('This recording has no supported unencrypted MP4 stream.');
  let media = trustedVideoUrl(source.url);
  for (let i = 0; i < 8; i++) {
    const result = await fetch(media, { redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if (result.status >= 300 && result.status < 400) {
      const location = result.headers.get('location');
      await result.body?.cancel();
      if (!location) throw new Error('Kaltura returned an incomplete video redirect.');
      media = trustedVideoUrl(location, media);
      continue;
    }
    if (!result.ok || !/^video\/mp4(?:;|$)/i.test(result.headers.get('content-type') || '')) {
      await result.body?.cancel();
      throw new Error('Kaltura did not return a supported MP4 video.');
    }
    return { response: result, filename: `kaltura-${player.entryId}.mp4` };
  }
  throw new Error('Too many redirects while downloading the Kaltura video.');
}
