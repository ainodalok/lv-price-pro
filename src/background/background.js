// MV3 Background Proxy for opt-in dual-site meta-search (Salidzini.lv + KurPirkt.lv)
// Works identically as Chrome MV3 Service Worker and Firefox MV3 Event Page.
// Zero static host_permissions, zero header spoofing, zero declarativeNetRequest.

import {
  META_PERM_PENDING_KEY,
  META_PERM_STATE_KEY,
  META_SEARCH_ORIGINS,
  STORAGE_KEY,
} from '../core/constants.js';

const api =
  typeof browser !== 'undefined' && browser?.runtime
    ? browser
    : typeof chrome !== 'undefined'
      ? chrome
      : null;

const isBrowserApi = typeof browser !== 'undefined' && Boolean(browser?.runtime);

const ALLOWED_HOSTS = new Set([
  'www.salidzini.lv',
  'salidzini.lv',
  'www.kurpirkt.lv',
  'kurpirkt.lv',
]);

const MAX_BODY_BYTES = 2.5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 12000;
const PENDING_TTL_MS = 60000;
const OUTBOUND_REDIRECTOR_PATH_RE =
  /^\/(?:out\.php|click(?:\.php|\/|$)|re[a-z0-9](?:\/|$)|go\/|redirect(?:\.php|\/|$))/i;

function isAllowedTargetUrl(u) {
  if (!(u instanceof URL)) return false;
  const hostLower = u.hostname.toLowerCase();
  return (
    u.protocol === 'https:' &&
    ALLOWED_HOSTS.has(hostLower) &&
    !u.username &&
    !u.password &&
    (!u.port || u.port === '443') &&
    !OUTBOUND_REDIRECTOR_PATH_RE.test(u.pathname || '')
  );
}

async function readResponseTextWithLimit(res, maxBytes, abortCtrl) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
    const chunks = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value == null) continue;
        const bytes =
          value instanceof Uint8Array
            ? value
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : null;
        const chunkBytes = bytes ? bytes.byteLength : utf8ByteLength(String(value));
        totalBytes += chunkBytes;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          try {
            abortCtrl?.abort();
          } catch {
            // ignore
          }
          return { tooLarge: true, text: '' };
        }
        if (bytes) {
          chunks.push(decoder ? decoder.decode(bytes, { stream: true }) : bytes);
        } else {
          chunks.push(String(value));
        }
      }
      if (decoder) {
        const tail = decoder.decode();
        if (tail) chunks.push(tail);
        return { tooLarge: false, text: chunks.join('') };
      }
      const text = chunks
        .map((c) => (typeof c === 'string' ? c : String.fromCharCode(...c)))
        .join('');
      return { tooLarge: false, text };
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }

  const text = await res.text();
  if (text.length > maxBytes || utf8ByteLength(text) > maxBytes) {
    return { tooLarge: true, text: '' };
  }
  return { tooLarge: false, text };
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

async function containsPermissions(origins) {
  if (!api?.permissions?.contains) return false;
  const req = { origins };
  try {
    if (isBrowserApi) {
      return Boolean(await api.permissions.contains(req));
    }
    return await new Promise((resolve) => {
      try {
        api.permissions.contains(req, (res) => {
          if (api.runtime?.lastError) resolve(false);
          else resolve(Boolean(res));
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

async function storageGet(key) {
  if (!api?.storage?.local) return undefined;
  try {
    if (isBrowserApi) {
      const res = await api.storage.local.get(key);
      return res ? res[key] : undefined;
    }
    return await new Promise((resolve) => {
      try {
        api.storage.local.get([key], (res) => {
          if (api.runtime?.lastError) resolve(undefined);
          else resolve(res ? res[key] : undefined);
        });
      } catch {
        resolve(undefined);
      }
    });
  } catch {
    return undefined;
  }
}

async function storageSet(obj) {
  if (!api?.storage?.local) return false;
  try {
    if (isBrowserApi) {
      await api.storage.local.set(obj);
      return true;
    }
    return await new Promise((resolve) => {
      try {
        api.storage.local.set(obj, () => {
          resolve(!api.runtime?.lastError);
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

async function storageRemove(key) {
  if (!api?.storage?.local?.remove) return false;
  try {
    if (isBrowserApi) {
      await api.storage.local.remove(key);
      return true;
    }
    return await new Promise((resolve) => {
      try {
        api.storage.local.remove(key, () => {
          resolve(!api.runtime?.lastError);
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

async function openTab(url) {
  if (!api?.tabs?.create) return false;
  try {
    if (isBrowserApi) {
      await api.tabs.create({ url, active: true });
      return true;
    }
    return await new Promise((resolve) => {
      try {
        api.tabs.create({ url, active: true }, () => {
          resolve(!api.runtime?.lastError);
        });
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

async function setPermFlag(granted) {
  await storageSet({
    [META_PERM_STATE_KEY]: {
      granted: Boolean(granted),
      updatedAt: Date.now(),
    },
  });
}

function utf8ByteLength(str) {
  try {
    if (typeof TextEncoder === 'function') {
      return new TextEncoder().encode(str).byteLength;
    }
  } catch {
    // fallback below
  }
  return str.length * 2;
}

async function handlePermissionsAdded() {
  const granted = await containsPermissions(META_SEARCH_ORIGINS);
  await setPermFlag(granted);
  if (!granted) return;

  try {
    const pendingRaw = await storageGet(META_PERM_PENDING_KEY);
    const pendingTs = Number(pendingRaw);
    const isPendingRecent =
      Number.isFinite(pendingTs) &&
      pendingTs > 0 &&
      Date.now() - pendingTs <= PENDING_TTL_MS;

    if (isPendingRecent) {
      await storageRemove(META_PERM_PENDING_KEY);
      const existing = await storageGet(STORAGE_KEY);
      if (isPlainObject(existing)) {
        if (existing.metaSearchEnabled !== true) {
          await storageSet({
            [STORAGE_KEY]: {
              ...existing,
              metaSearchEnabled: true,
            },
          });
        }
      } else {
        await storageSet({
          [STORAGE_KEY]: { metaSearchEnabled: true },
        });
      }
    }
  } catch {
    // ignore storage errors
  }
}

async function handlePermissionsRemoved() {
  const granted = await containsPermissions(META_SEARCH_ORIGINS);
  await setPermFlag(granted);
}

async function handleCrossFetch(msg, sender) {
  if (!sender?.tab) {
    return {
      ok: false,
      errorCode: 'NO_TAB_CONTEXT',
      message: 'Запрос разрешён только из вкладки браузера',
    };
  }

  if (sender.tab.incognito) {
    return {
      ok: false,
      errorCode: 'INCOGNITO_DISABLED',
      message: 'Общий поиск S+K отключён в приватном окне для изоляции cookies',
    };
  }

  const rawUrl = typeof msg?.url === 'string' ? msg.url.trim() : '';
  if (!rawUrl) {
    return {
      ok: false,
      errorCode: 'DISALLOWED_URL',
      message: 'Некорректный адрес запроса',
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      errorCode: 'DISALLOWED_URL',
      message: 'Некорректный адрес запроса',
    };
  }

  if (!isAllowedTargetUrl(parsedUrl)) {
    return {
      ok: false,
      errorCode: 'DISALLOWED_URL',
      message: 'Адрес не входит в разрешённый список сайтов',
    };
  }

  const originPattern = `${parsedUrl.origin}/*`;
  const hasPerm = await containsPermissions([originPattern]);
  if (!hasPerm) {
    return {
      ok: false,
      errorCode: 'PERMISSION_REVOKED',
      message: `Нет разрешения на фоновый доступ к ${parsedUrl.hostname}`,
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  }, FETCH_TIMEOUT_MS);

  try {
    // Use redirect: 'follow' (under WHATWG Fetch, 'manual' yields opaqueredirect with empty headers in Chrome/Firefox MV3)
    const res = await fetch(parsedUrl.toString(), {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal: ctrl.signal,
    });

    const finalUrl = res.url || parsedUrl.toString();
    let finalUrlObj;
    try {
      finalUrlObj = new URL(finalUrl);
    } catch {
      try {
        res.body?.cancel?.();
      } catch {
        // ignore
      }
      return {
        ok: false,
        errorCode: 'DISALLOWED_URL',
        status: res.status,
        message: 'Некорректный адрес перенаправления',
      };
    }

    if (!isAllowedTargetUrl(finalUrlObj)) {
      try {
        res.body?.cancel?.();
      } catch {
        // ignore
      }
      return {
        ok: false,
        errorCode: 'DISALLOWED_URL',
        status: res.status,
        message: 'Перенаправление на посторонний домен заблокировано',
      };
    }

    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader != null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        try {
          res.body?.cancel?.();
        } catch {
          // ignore
        }
        return {
          ok: false,
          errorCode: 'BODY_TOO_LARGE',
          status: res.status,
          message: 'Ответ сервера превышает лимит 2.5 МБ',
        };
      }
    }

    const { tooLarge, text: html } = await readResponseTextWithLimit(res, MAX_BODY_BYTES, ctrl);
    if (tooLarge) {
      return {
        ok: false,
        errorCode: 'BODY_TOO_LARGE',
        status: res.status,
        message: 'Ответ сервера превышает лимит 2.5 МБ',
      };
    }

    return {
      ok: res.ok,
      status: res.status,
      finalUrl,
      cfMitigated: res.headers.get('cf-mitigated') || '',
      retryAfter: res.headers.get('retry-after') || '',
      html,
    };
  } catch (err) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) {
      return {
        ok: false,
        errorCode: 'TIMEOUT',
        status: 0,
        message: 'Превышено время ожидания (12 с)',
      };
    }
    return {
      ok: false,
      errorCode: 'NETWORK_ERROR',
      status: 0,
      message: String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function routeMessage(msg, sender) {
  if (!sender?.id || sender.id !== api?.runtime?.id) {
    return {
      ok: false,
      errorCode: 'UNAUTHORIZED_SENDER',
      message: 'Запрос от неизвестного источника отклонён',
    };
  }

  switch (msg.type) {
    case 'LVPP_META_STATUS': {
      const incognito = Boolean(sender?.tab?.incognito);
      const granted = await containsPermissions(META_SEARCH_ORIGINS);
      return {
        ok: true,
        supported: true,
        granted,
        incognito,
      };
    }
    case 'LVPP_OPEN_PERMS_TAB': {
      const url = api.runtime.getURL('popup/permissions.html');
      await openTab(url);
      return { ok: true };
    }
    case 'LVPP_CROSS_FETCH':
      return handleCrossFetch(msg, sender);
    default:
      return null;
  }
}

// Top-level listener registration (mandatory for Chrome MV3 Service Worker & Firefox MV3 Event Page)
if (api?.permissions?.onAdded?.addListener) {
  api.permissions.onAdded.addListener(() => {
    handlePermissionsAdded().catch(() => {});
  });
}

if (api?.permissions?.onRemoved?.addListener) {
  api.permissions.onRemoved.addListener(() => {
    handlePermissionsRemoved().catch(() => {});
  });
}

if (api?.runtime?.onMessage?.addListener) {
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const msgType = msg && typeof msg === 'object' ? msg.type : '';
    if (
      msgType !== 'LVPP_META_STATUS' &&
      msgType !== 'LVPP_OPEN_PERMS_TAB' &&
      msgType !== 'LVPP_CROSS_FETCH'
    ) {
      return false;
    }

    let responded = false;
    const reply = (payload) => {
      if (responded) return;
      responded = true;
      try {
        sendResponse(payload);
      } catch {
        // channel already closed
      }
    };

    routeMessage(msg, sender).then(
      (res) => reply(res),
      (err) =>
        reply({
          ok: false,
          errorCode: 'NETWORK_ERROR',
          status: 0,
          message: String(err?.message || err),
        })
    );

    return true;
  });
}
