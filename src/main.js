// Entry point for Extension content script & Userscript

import { detectAdapter } from './adapters/index.js';
import { isChallengeDocument } from './core/safety.js';
import { LvPriceProApp } from './ui/app.js';
import { STYLES_CSS } from './ui/styles.inline.js';

function bootstrap() {
  if (window.__LV_PRICE_PRO_MOUNTED__) return;

  // NEVER mount or hide the page if Cloudflare / CAPTCHA / anti-bot verification is shown!
  if (isChallengeDocument(document)) return;

  const adapter = detectAdapter(window.location.hostname);
  if (!adapter) return;

  const urlObj = new URL(window.location.href);
  const pageType = adapter.detectPageType(document, urlObj);
  if (pageType === 'other') return;

  window.__LV_PRICE_PRO_MOUNTED__ = true;

  const initialParsed = pageType === 'results' ? adapter.parseDocument(document, window.location.href) : null;
  const app = new LvPriceProApp(adapter, pageType, initialParsed, STYLES_CSS);
  app.mount().catch((err) => {
    console.error('[LV Price Pro] mount failed:', err);
    document.documentElement.classList.remove('lvpp-active');
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
