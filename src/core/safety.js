// Anti-bot / Cloudflare / CAPTCHA / GDPR consent-overlay detection
// Ensures LV Price Pro NEVER hides human verification or consent dialogs and immediately halts
// background page fetches on challenge/rate-limit responses.

const HARD_CHALLENGE_SELECTORS = [
  '#challenge-running',
  '#challenge-stage',
  '#challenge-form',
  '#challenge-error-text',
  '#cf-challenge-running',
  '#cf-wrapper',
  'input[name="cf-turnstile-response"]',
  'input[name="h-captcha-response"]',
  'form#check_form .h-captcha',
  'iframe[src*="challenges.cloudflare.com"]',
  'script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"]',
  'meta[http-equiv="refresh"][content*="cdn-cgi"]',
  '#px-captcha',
];

const PASSIVE_CAPTCHA_SELECTORS = [
  '.cf-turnstile',
  '.g-recaptcha',
  '.h-captcha',
];

const SITE_DOM_SELECTORS =
  'main > article, main > .search-stats, form#search_form, form#headsearchform, .main_container .precebloks';

const CHALLENGE_TITLE_RE =
  /just a moment|attention required|checking your browser|verify you are human|access denied|one more step|ddos-guard|security check|please wait\.\.\.|один момент|подтвердите, что вы человек|проверка безопасности|tikai mirkli|apstipriniet, ka esat cilvēks/i;

const CHALLENGE_BODY_RE =
  /enable javascript and cookies to continue|verify you are human|checking if the site connection is secure|cloudflare ray id|подтвердите, что вы человек|проверка безопасности подключения|apstipriniet, ka esat cilvēks/i;

// Target actual visible blocking dialogs/backdrops rather than 0x0 outer CMP wrapper roots
const CONSENT_SELECTORS = [
  '#onetrust-banner-sdk',
  '.onetrust-pc-dark-filter',
  '#didomi-notice',
  '.fc-dialog-overlay',
  '#CybotCookiebotDialog',
  '.qc-cmp2-summary-buttons',
];

function extractVisibleText(doc) {
  try {
    if (!doc.body) return '';
    // Avoid reading huge inline <style>/<script> blocks that could bury challenge copy
    const clone = doc.body.cloneNode(true);
    clone.querySelectorAll('style, script, noscript, svg').forEach((el) => el.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
  } catch {
    return (doc.body?.textContent || '').slice(0, 4000);
  }
}

export function isChallengeDocument(doc) {
  if (!doc) return false;
  try {
    // Hard Cloudflare / Turnstile / hCaptcha interstitial indicators ALWAYS win
    for (const sel of HARD_CHALLENGE_SELECTORS) {
      if (doc.querySelector(sel)) return true;
    }

    const hasNormalSiteDom = Boolean(doc.querySelector(SITE_DOM_SELECTORS));

    // Only check title/passive captcha/body text when normal site DOM is absent,
    // so searching for a product named "Just a Moment" or "Access Denied" won't disable the UI!
    if (!hasNormalSiteDom) {
      if (CHALLENGE_TITLE_RE.test(String(doc.title || ''))) return true;
      for (const sel of PASSIVE_CAPTCHA_SELECTORS) {
        if (doc.querySelector(sel)) return true;
      }
      if (CHALLENGE_BODY_RE.test(extractVisibleText(doc))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function hasBlockingConsentOverlay(doc) {
  if (!doc) return false;
  try {
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const getCS = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
    if (!getCS) return false;

    for (const sel of CONSENT_SELECTORS) {
      const nodes = doc.querySelectorAll(sel);
      for (const el of nodes) {
        if (!el || el.hidden) continue;
        const cs = getCS(el);
        const opacity = cs.opacity === '' || cs.opacity == null ? 1 : Number(cs.opacity);
        if (cs.display === 'none' || cs.visibility === 'hidden' || !(opacity > 0)) {
          continue;
        }
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (rect && rect.width >= 120 && rect.height >= 60) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

const MIN_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 120000;

export function parseRetryAfterMs(headerVal) {
  if (headerVal == null) return null;
  const raw = String(headerVal).trim();
  if (!raw) return null;

  // RFC 9110 delta-seconds (e.g. "12" or "1.5")
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (!Number.isFinite(secs)) return null;
    const ms = Math.round(secs * 1000);
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
  }

  // RFC 9110 HTTP-date (must contain letters so negative numbers like "-5" are rejected)
  if (/[a-z]/i.test(raw)) {
    const targetTs = Date.parse(raw);
    if (Number.isFinite(targetTs)) {
      const deltaMs = Math.round(targetTs - Date.now());
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, deltaMs));
    }
  }

  return null;
}

export function classifyResponseError(res, doc) {
  let hasCfMitigated = false;
  let status = 0;
  let retryAfterMs = null;
  if (res) {
    const mitigated = res.headers?.get?.('cf-mitigated') || '';
    hasCfMitigated = /challenge/i.test(mitigated);
    status = Number(res.status || 0);
    retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
  }
  const hasChallengeDom = isChallengeDocument(doc);
  const isChallenge = hasCfMitigated || status === 403 || hasChallengeDom;
  const isRateLimit = !isChallenge && (status === 429 || status === 503);
  return { isChallenge, isRateLimit, retryAfterMs };
}

export function isChallengeResponse(res, doc) {
  return classifyResponseError(res, doc).isChallenge;
}
