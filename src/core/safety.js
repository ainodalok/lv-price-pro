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
  'iframe[src*="challenges.cloudflare.com"]',
  'script[src*="/cdn-cgi/challenge-platform/"]',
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

const CONSENT_SELECTORS = [
  '.fc-consent-root',
  '#onetrust-consent-sdk',
  '#CybotCookiebotDialog',
  '.qc-cmp2-container',
  '#didomi-host',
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
    // Hard Cloudflare / Turnstile interstitial indicators ALWAYS win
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
    for (const sel of CONSENT_SELECTORS) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function isChallengeResponse(res, doc) {
  if (res) {
    const mitigated = res.headers?.get?.('cf-mitigated') || '';
    if (/challenge/i.test(mitigated)) return true;
    if (res.status === 403 || res.status === 429 || res.status === 503) return true;
  }
  return isChallengeDocument(doc);
}
