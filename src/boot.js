// LV Price Pro — Anti-FOUC Boot Cloak (document_start, zero dependencies)
// - NEVER hides <body> with display:none (preserves Turnstile/hCaptcha iframe dimensions & CMP dialogs)
// - Uses scoped visibility:hidden ONLY on verified Salidzini & KurPirkt content containers
// - Explicit uncloak whitelist + hard 2500ms fail-open watchdog (window.__lvppUncloak)

(function () {
  'use strict';

  try {
    if (window.top !== window.self) return;
    if (typeof window.name === 'string' && window.name.indexOf('lvpp_cf_verify_') === 0) return;
    if (document.getElementById('lvpp-root') || document.getElementById('lvpp-boot-cloak')) return;

    var disabled = false;
    var theme = 'dark';
    try {
      disabled = window.localStorage.getItem('lvpp_disabled_cache') === '1';
      var cachedTheme = window.localStorage.getItem('lvpp_theme_cache');
      if (cachedTheme === 'light' || cachedTheme === 'dark') theme = cachedTheme;
    } catch (_) {
      // ignore Safari Private Mode / storage errors
    }
    if (disabled) return;

    var host = (window.location.hostname || '').toLowerCase();
    var path = window.location.pathname || '/';
    if (/^\/cdn-cgi(?:\/|$)/i.test(path)) return;

    var isSalidzini = /(^|\.)salidzini\.lv$/i.test(host);
    var isKurpirkt = /(^|\.)kurpirkt\.lv$/i.test(host);
    if (!isSalidzini && !isKurpirkt) {
      var testSite =
        (host === '127.0.0.1' || host === 'localhost')
          ? (document.documentElement && document.documentElement.getAttribute('data-lvpp-test-site'))
          : null;
      isSalidzini = testSite === 'salidzini';
      isKurpirkt = testSite === 'kurpirkt';
      if (!isSalidzini && !isKurpirkt) return;
    }

    if (isSalidzini) {
      if (
        /^\/(?:veikals|veikali|katalogs|akcijas|jaunumi|palidziba|kontakti|par-mums|noteikumi|privatums|reklama)(?:\/|$)/i.test(path) ||
        (/\.php$/i.test(path) && !/^\/cena\.php$/i.test(path))
      ) {
        return;
      }
    } else if (isKurpirkt) {
      if (!/^\/(?:$|index\.php$|cena\.php$)/i.test(path)) {
        return;
      }
    }

    var bg = theme === 'light' ? '#f4f6fa' : '#0d1117';
    var cloakTargets = isSalidzini
      ? 'html.lvpp-boot-cloak body > header, html.lvpp-boot-cloak body > nav, html.lvpp-boot-cloak body > main, html.lvpp-boot-cloak body > footer, html.lvpp-boot-cloak form#search_form, html.lvpp-boot-cloak main > article, html.lvpp-boot-cloak main > .search-stats, html.lvpp-boot-cloak main > .paging, html.lvpp-boot-cloak main > .related-search'
      : 'html.lvpp-boot-cloak .main_container, html.lvpp-boot-cloak .head_container, html.lvpp-boot-cloak .header_container, html.lvpp-boot-cloak form#headsearchform, html.lvpp-boot-cloak #head_resultcount, html.lvpp-boot-cloak #head_showacc, html.lvpp-boot-cloak .precebloks, html.lvpp-boot-cloak .paging, html.lvpp-boot-cloak .othersearch, html.lvpp-boot-cloak body > footer';

    var uncloakWhitelist = [
      '#challenge-running',
      '#challenge-stage',
      '#challenge-form',
      '#cf-wrapper',
      '#cf-challenge-running',
      '.cf-turnstile',
      '.h-captcha',
      '.g-recaptcha',
      '#px-captcha',
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="hcaptcha.com"]',
      '#onetrust-consent-sdk',
      '#onetrust-banner-sdk',
      '#didomi-host',
      '#didomi-notice',
      '.fc-consent-root',
      '.fc-dialog-overlay',
      '#CybotCookiebotDialog',
      '.qc-cmp2-container',
    ].join(', ');

    var style = document.createElement('style');
    style.id = 'lvpp-boot-cloak';
    style.textContent =
      'html.lvpp-boot-cloak, html.lvpp-boot-cloak body { background-color: ' + bg + ' !important; }\n' +
      cloakTargets + ' { visibility: hidden !important; }\n' +
      uncloakWhitelist + ' { visibility: visible !important; pointer-events: auto !important; }\n';

    var root = document.documentElement;
    if (root) root.classList.add('lvpp-boot-cloak');
    (document.head || root).appendChild(style);

    var watchdog = null;
    var uncloak = function () {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      try {
        if (document.documentElement) document.documentElement.classList.remove('lvpp-boot-cloak');
        var el = document.getElementById('lvpp-boot-cloak');
        if (el) el.remove();
      } catch (_) {
        // ignore
      }
    };

    window.__lvppUncloak = uncloak;
    watchdog = setTimeout(uncloak, 2500);
  } catch (_) {
    // Fail open on any unexpected environment error
  }
})();
