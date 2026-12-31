// Hardened entry point for Extension content script & Userscript
// - Module-scoped mount guard (not spoofable by host-page scripts)
// - Zero-Iframe desktop verification popup return handler before tryMount()
// - 4-Level Fail-Open Parsing Canary (never hides site if upstream markup changes)
// - BFCache-safe pagehide resource cleanup (zero unload listeners)

import { parseWithFallback } from './adapters/fallbackParser.js';
import { detectAdapter } from './adapters/index.js';
import { closeCfResources, tryHandleVerifyPopupReturn } from './core/cfVerify.js';
import { closeFetchGateResources } from './core/fetchGate.js';
import { flushOmnibusNow } from './core/omnibusStore.js';
import { hasBlockingConsentOverlay, isChallengeDocument } from './core/safety.js';
import { LvPriceProApp } from './ui/app.js';
import { STYLES_CSS } from './ui/styles.inline.js';

let isMounted = false;
let lifecycleBound = false;

function uncloak() {
  try {
    if (typeof window.__lvppUncloak === 'function') {
      window.__lvppUncloak();
    }
  } catch {
    // ignore
  }
  try {
    document.documentElement?.classList?.remove('lvpp-boot-cloak');
    document.getElementById('lvpp-boot-cloak')?.remove();
  } catch {
    // ignore
  }
}

function bindLifecycle() {
  if (lifecycleBound) return;
  lifecycleBound = true;
  // Use pagehide (NEVER unload) to preserve BFCache eligibility on Safari iOS & Firefox Android
  window.addEventListener('pagehide', () => {
    try {
      Promise.resolve(flushOmnibusNow()).catch(() => {});
    } catch {
      // ignore
    }
    closeFetchGateResources();
    closeCfResources();
  });
}

function cleanupFailedMount() {
  isMounted = false;
  uncloak();
  try {
    document.documentElement.classList.remove('lvpp-active');
    document.getElementById('lvpp-root')?.remove();
    document.getElementById('lvpp-host-style')?.remove();
  } catch {
    // ignore cleanup errors
  }
}

function mountCanaryFailOpenPill() {
  try {
    if (document.getElementById('lvpp-canary-pill')) return;
    const host = document.createElement('div');
    host.id = 'lvpp-canary-pill';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .lvpp-canary {
        position: fixed;
        right: 14px;
        bottom: max(14px, env(safe-area-inset-bottom, 0px));
        z-index: 2147483000;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 8px 12px;
        border-radius: 999px;
        background: #1c1917;
        color: #fef3c7;
        border: 1px solid #d97706;
        box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35);
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
        max-width: calc(100vw - 28px);
      }
      .lvpp-canary-close {
        appearance: none;
        border: 0;
        background: transparent;
        color: #fde68a;
        cursor: pointer;
        font-size: 14px;
        line-height: 1;
        padding: 2px 4px;
        border-radius: 4px;
      }
      .lvpp-canary-close:hover {
        background: rgba(255, 255, 255, 0.12);
      }
    `;
    shadow.appendChild(style);

    const pill = document.createElement('div');
    pill.className = 'lvpp-canary';
    pill.setAttribute('role', 'status');

    const text = document.createElement('span');
    text.textContent = '⚠ Вёрстка сайта изменилась — показан оригинал';
    pill.appendChild(text);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lvpp-canary-close';
    closeBtn.title = 'Скрыть уведомление';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => host.remove());
    pill.appendChild(closeBtn);

    shadow.appendChild(pill);
    (document.documentElement || document.body).appendChild(host);
  } catch {
    // ignore DOM errors
  }
}

function tryMount() {
  if (isMounted) return;
  bindLifecycle();

  // Never mount inside third-party frames
  if (window.top !== window.self) {
    uncloak();
    return;
  }

  const adapter = detectAdapter(window.location.hostname);
  if (!adapter) {
    uncloak();
    return;
  }

  const urlObj = new URL(window.location.href);

  // Early intercept for desktop Zero-Iframe verification popup before mounting overlay
  if (tryHandleVerifyPopupReturn(adapter, document, urlObj)) {
    uncloak();
    return;
  }

  if (isChallengeDocument(document)) {
    uncloak();
    return;
  }

  const pageType = adapter.detectPageType(document, urlObj);
  if (pageType === 'other') {
    uncloak();
    return;
  }

  // If a GDPR consent dialog is currently covering the screen, uncloak immediately and wait
  // for the user to dismiss it instead of hiding the consent overlay!
  if (hasBlockingConsentOverlay(document)) {
    uncloak();
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      obs.disconnect();
    };
    const obs = new MutationObserver(() => {
      if (!hasBlockingConsentOverlay(document)) {
        finish();
        tryMount();
      }
    });
    timer = setTimeout(() => {
      finish();
      if (!hasBlockingConsentOverlay(document)) {
        tryMount();
      }
    }, 15000);
    obs.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
    });
    return;
  }

  let initialParsed = null;
  if (pageType === 'results') {
    try {
      initialParsed = parseWithFallback(adapter, document, window.location.href);
    } catch (err) {
      console.error('[LV Price Pro] parse failed:', err);
      uncloak();
      return;
    }
    if (initialParsed?.canaryTriggered === true) {
      uncloak();
      mountCanaryFailOpenPill();
      return;
    }
  }

  isMounted = true;
  try {
    const app = new LvPriceProApp(adapter, pageType, initialParsed, STYLES_CSS);
    app.mount()
      .then(() => {
        uncloak();
      })
      .catch((err) => {
        console.error('[LV Price Pro] mount failed:', err);
        cleanupFailedMount();
      });
  } catch (err) {
    console.error('[LV Price Pro] init failed:', err);
    cleanupFailedMount();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', tryMount, { once: true });
} else {
  tryMount();
}
