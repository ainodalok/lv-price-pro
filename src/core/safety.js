// Anti-bot / Cloudflare / CAPTCHA / error-page detection
// Ensures LV Price Pro NEVER hides a human-verification challenge and immediately halts
// background page fetches if a site asks for verification or rate-limits requests.

const CHALLENGE_SELECTORS = [
  '#challenge-running',
  '#challenge-stage',
  '#challenge-form',
  '#cf-challenge-running',
  '#cf-wrapper',
  '.cf-turnstile',
  'iframe[src*="challenges.cloudflare.com"]',
  'script[src*="challenges.cloudflare.com"]',
  '.g-recaptcha',
  '.h-captcha',
  '#px-captcha',
];

const CHALLENGE_TITLE_RE =
  /just a moment|attention required|checking your browser|verify you are human|access denied|one more step|ddos-guard|security check|please wait\.\.\.|captcha/i;

export function isChallengeDocument(doc) {
  if (!doc) return false;
  try {
    const title = String(doc.title || '');
    if (CHALLENGE_TITLE_RE.test(title)) return true;

    for (const sel of CHALLENGE_SELECTORS) {
      if (doc.querySelector(sel)) return true;
    }

    // Cloudflare interstitial often sets meta refresh or specific body text without site header
    const bodyText = (doc.body?.textContent || '').slice(0, 1200);
    if (
      /enable javascript and cookies to continue|verify you are human|checking if the site connection is secure|cloudflare ray id/i.test(
        bodyText
      )
    ) {
      return true;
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
